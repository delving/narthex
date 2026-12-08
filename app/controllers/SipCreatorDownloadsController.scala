//===========================================================================
//    Copyright 2024 Delving B.V.
//
//    Licensed under the Apache License, Version 2.0 (the "License");
//    you may not use this file except in compliance with the License.
//    You may obtain a copy of the License at
//
//    http://www.apache.org/licenses/LICENSE-2.0
//
//    Unless required by applicable law or agreed to in writing, software
//    distributed under the License is distributed on an "AS IS" BASIS,
//    WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//    See the License for the specific language governing permissions and
//    limitations under the License.
//===========================================================================

package controllers

import java.time.Instant
import javax.inject._
import scala.collection.concurrent.TrieMap
import scala.concurrent.{ExecutionContext, Future}
import scala.concurrent.duration._
import scala.util.matching.Regex
import play.api.mvc._
import play.api.libs.json._
import play.api.libs.ws.WSClient
import play.api.Logging

/**
 * Controller for the SIP Creator downloads page.
 *
 * Fetches and parses the nginx directory listings of releases and snapshots on
 * download.delving.io. Each listing is kept in memory per source and served
 * stale-while-error: a failed or empty fetch never replaces the last good list,
 * it only records the error. The response tells the page, per source, whether
 * the last fetch failed, why, and when the list shown was fetched, so the page
 * can point the user at the download server directly instead of showing an
 * empty list without explanation.
 */
@Singleton
class SipCreatorDownloadsController @Inject()(
  ws: WSClient
)(implicit ec: ExecutionContext) extends InjectedController with Logging {

  private val BaseUrl = "https://download.delving.io/build/sip-creator"
  private val FallbackUrl = s"$BaseUrl/"
  /** How long a good listing is served before it is fetched again. */
  private val FreshFor = 1.hour
  /** How long after a failed fetch the next request may try again (a manual refresh always does). */
  private val RetryAfterError = 1.minute

  // JSON format for download file info
  case class DownloadFile(os: String, arch: String, ext: String, url: String, filename: String)
  case class VersionInfo(version: String, date: Option[String], files: Seq[DownloadFile])

  implicit val downloadFileWrites: Writes[DownloadFile] = Json.writes[DownloadFile]
  implicit val versionInfoWrites: Writes[VersionInfo] = Json.writes[VersionInfo]

  /** One directory listing on the download server: "releases" or "snapshots". */
  private case class Source(name: String, url: String, isSnapshot: Boolean)

  private val Sources = Seq(
    Source("releases", s"$BaseUrl/releases/", isSnapshot = false),
    Source("snapshots", s"$BaseUrl/snapshots/", isSnapshot = true)
  )

  /**
   * What we know about one source: the last good list and when it was fetched,
   * plus the error of the last attempt if that attempt failed.
   */
  private case class SourceState(
    versions: Seq[VersionInfo] = Seq.empty,
    lastSuccess: Option[Instant] = None,
    lastAttempt: Option[Instant] = None,
    error: Option[String] = None
  )

  // ponytail: in-memory per node, lost on restart; concurrent requests may fetch twice, last write wins
  private val states = TrieMap.empty[String, SourceState]

  /**
   * Get the SIP Creator downloads list (releases and snapshots).
   *
   * Serves each source from memory while it is fresh; otherwise fetches it.
   * `refresh=true` fetches both sources now, which is how the page's Refresh
   * button recovers from a failed fetch.
   *
   * Response: `releases`, `snapshots` (as before), `sources.<name>` with `ok`,
   * `error`, `lastSuccess` and `url`, and `fallbackUrl`.
   */
  def getDownloads(refresh: Boolean = false) = Action.async { _ =>
    Future.sequence(Sources.map(s => current(s, refresh))).map { results =>
      val byName = results.map { case (s, st) => s.name -> st }.toMap
      Ok(Json.obj(
        "releases" -> byName("releases").versions,
        "snapshots" -> byName("snapshots").versions,
        "sources" -> JsObject(results.map { case (s, st) =>
          s.name -> Json.obj(
            "ok" -> st.error.isEmpty,
            "error" -> st.error,
            "lastSuccess" -> st.lastSuccess,
            "url" -> s.url
          )
        }),
        "fallbackUrl" -> FallbackUrl
      ))
    }
  }

  /** The state of a source, fetching it first when it is due or a refresh was asked. */
  private def current(s: Source, refresh: Boolean): Future[(Source, SourceState)] = {
    val st = states.getOrElse(s.name, SourceState())
    val wait = if (st.error.isEmpty) FreshFor else RetryAfterError
    val due = refresh || st.lastAttempt.forall(_.isBefore(Instant.now.minusMillis(wait.toMillis)))
    if (due) fetch(s, st).map(s -> _) else Future.successful(s -> st)
  }

  /**
   * Fetch and parse one listing. A non-200, an exception (including the 30 s
   * timeout) or a listing that parses to no versions counts as a failure: the
   * previous list is kept and the error recorded and logged.
   */
  private def fetch(s: Source, previous: SourceState): Future[SourceState] = {
    val started = System.nanoTime()
    val startedAt = Instant.now
    ws.url(s.url)
      .withRequestTimeout(30.seconds)
      .get()
      .map { response =>
        if (response.status != 200) {
          Left(s"HTTP ${response.status}")
        } else {
          val versions = parseDirectoryListing(response.body, s.url, s.isSnapshot)
          if (versions.isEmpty) Left(s"listing of ${response.body.length} bytes contained no SIP-Creator files")
          else Right(versions)
        }
      }
      .recover { case e: Exception => Left(s"${e.getClass.getSimpleName}: ${e.getMessage}") }
      .map { result =>
        val now = Instant.now
        val tookMs = (System.nanoTime() - started) / 1000000
        val next = result match {
          case Right(versions) =>
            if (previous.error.isDefined) logger.info(s"SIP-Creator downloads: ${s.url} fetched again after earlier failure (${versions.size} versions, $tookMs ms)")
            SourceState(versions, Some(now), Some(now), None)
          case Left(error) =>
            // Build on the state as it is now, not as it was when this fetch started:
            // a concurrent fetch may have succeeded meanwhile, and that newer list wins.
            val latest = states.getOrElse(s.name, previous)
            logger.warn(
              s"SIP-Creator downloads: fetching ${s.url} failed after $tookMs ms: $error; " +
              s"serving ${latest.versions.size} cached versions from ${latest.lastSuccess.getOrElse("never")}"
            )
            if (latest.lastSuccess.exists(_.isAfter(startedAt))) latest
            else latest.copy(lastAttempt = Some(now), error = Some(error))
        }
        states.put(s.name, next)
        next
      }
  }

  // Regex patterns for parsing filenames
  // Release: sip-creator-{VERSION}-{OS}-{ARCH}.{EXT}
  // Snapshot: sip-creator-{VERSION}-SNAPSHOT-{TIMESTAMP}-{COMMIT}.{EXT}
  // Universal JAR: sip-creator-{VERSION}.jar or sip-creator-{VERSION}-SNAPSHOT-{TIMESTAMP}-{COMMIT}.jar

  private val ReleasePattern: Regex =
    """sip-creator-([^-]+-?(?:RC\d+|BETA\d*|ALPHA\d*)?)-([a-z]+)-([a-z0-9_]+)\.(tar\.gz|tar\.xz|dmg|msi|zip|jar)""".r

  private val ReleaseJarPattern: Regex =
    """sip-creator-([^-]+-?(?:RC\d+|BETA\d*|ALPHA\d*)?)\.(jar)""".r

  private val SnapshotPattern: Regex =
    """sip-creator-([^-]+)-SNAPSHOT-(\d{4}-\d{2}-\d{2}T\d{6})-([a-f0-9]+)-([a-z]+)-([a-z0-9_]+)\.(tar\.gz|tar\.xz|dmg|msi|zip|jar)""".r

  private val SnapshotJarPattern: Regex =
    """sip-creator-([^-]+)-SNAPSHOT-(\d{4}-\d{2}-\d{2}T\d{6})-([a-f0-9]+)\.(jar)""".r

  private def parseDirectoryListing(html: String, baseUrl: String, isSnapshot: Boolean): Seq[VersionInfo] = {
    // Parse HTML to extract file links (nginx autoindex format with title attribute)
    // <a href="filename" title="filename">filename</a>
    val linkPattern = """<a href="([^"]+)"[^>]*>""".r
    val filenames = linkPattern.findAllMatchIn(html).map(_.group(1)).toSeq
      .filterNot(_.startsWith(".."))
      .filterNot(_.endsWith("/"))

    val files = filenames.flatMap { filename =>
      parseFilename(filename, baseUrl, isSnapshot)
    }

    // Group by version
    val byVersion = files.groupBy(_._1).map { case (version, versionFiles) =>
      // For snapshots, use the latest timestamp from all files in this commit group
      val dates = versionFiles.flatMap(_._2)
      val latestDate = if (dates.nonEmpty) Some(dates.max) else None
      val downloadFiles = versionFiles.map(_._3)
      VersionInfo(version, latestDate, downloadFiles)
    }.toSeq

    // Sort by version (newest first)
    if (isSnapshot) {
      // For snapshots, sort by latest timestamp in each commit group
      byVersion.sortBy { v =>
        v.date.getOrElse("")
      }.reverse
    } else {
      // For releases, sort by semantic version
      byVersion.sortBy(v => parseSemanticVersion(v.version)).reverse
    }
  }

  private def parseFilename(filename: String, baseUrl: String, isSnapshot: Boolean): Option[(String, Option[String], DownloadFile)] = {
    val url = baseUrl + filename

    if (isSnapshot) {
      // Try snapshot with OS/arch first
      // Group by commit hash (not timestamp) since CI builds platforms sequentially
      SnapshotPattern.findFirstMatchIn(filename).map { m =>
        val version = s"${m.group(1)}-SNAPSHOT"
        val timestamp = m.group(2)
        val commit = m.group(3)
        val os = normalizeOs(m.group(4))
        val arch = m.group(5)
        val ext = m.group(6)
        // Use commit hash as version key to group all platform builds together
        (s"$version ($commit)", Some(formatTimestamp(timestamp)), DownloadFile(os, arch, ext, url, filename))
      }.orElse {
        // Try snapshot JAR (universal)
        SnapshotJarPattern.findFirstMatchIn(filename).map { m =>
          val version = s"${m.group(1)}-SNAPSHOT"
          val timestamp = m.group(2)
          val commit = m.group(3)
          val ext = m.group(4)
          (s"$version ($commit)", Some(formatTimestamp(timestamp)), DownloadFile("universal", "any", ext, url, filename))
        }
      }
    } else {
      // Try release with OS/arch first
      ReleasePattern.findFirstMatchIn(filename).map { m =>
        val version = m.group(1)
        val os = normalizeOs(m.group(2))
        val arch = m.group(3)
        val ext = m.group(4)
        (version, None, DownloadFile(os, arch, ext, url, filename))
      }.orElse {
        // Try release JAR (universal)
        ReleaseJarPattern.findFirstMatchIn(filename).map { m =>
          val version = m.group(1)
          val ext = m.group(2)
          (version, None, DownloadFile("universal", "any", ext, url, filename))
        }
      }
    }
  }

  private def normalizeOs(os: String): String = os match {
    case "linux" => "Linux"
    case "macos" | "osx" | "darwin" => "macOS"
    case "windows" | "win" => "Windows"
    case other => other.capitalize
  }

  private def formatTimestamp(ts: String): String = {
    // Convert "2025-07-18T115327" to "2025-07-18 11:53:27"
    try {
      val date = ts.take(10)
      val time = ts.drop(11)
      if (time.length >= 6) {
        s"$date ${time.take(2)}:${time.slice(2, 4)}:${time.slice(4, 6)}"
      } else {
        ts
      }
    } catch {
      case _: Exception => ts
    }
  }

  private def parseSemanticVersion(version: String): (Int, Int, Int, Int, String) = {
    // Parse versions like "1.4.0", "1.4.0-RC1", "1.3.0"
    val versionPattern = """(\d+)\.(\d+)\.(\d+)(?:-([A-Z]+)(\d*))?""".r
    version match {
      case versionPattern(major, minor, patch, prerelease, num) =>
        val prereleaseOrder = Option(prerelease) match {
          case None => 999 // Release versions come after pre-releases
          case Some("RC") => 100
          case Some("BETA") => 50
          case Some("ALPHA") => 25
          case _ => 0
        }
        val prereleaseNum = Option(num).filter(_.nonEmpty).map(_.toInt).getOrElse(0)
        (major.toInt, minor.toInt, patch.toInt, prereleaseOrder, prereleaseNum.toString)
      case _ =>
        (0, 0, 0, 0, version)
    }
  }
}
