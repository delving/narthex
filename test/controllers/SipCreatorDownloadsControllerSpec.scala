package controllers

import mockws.{MockWS, MockWSHelpers}
import org.scalatest.BeforeAndAfterAll
import org.scalatest.matchers.should.Matchers
import org.scalatest.wordspec.AnyWordSpec
import play.api.libs.json.JsValue
import play.api.mvc.Result
import play.api.mvc.Results._
import play.api.test.FakeRequest
import play.api.test.Helpers._

import scala.concurrent.ExecutionContext.Implicits.global

/**
 * The downloads page must never silently show an empty list: a failed fetch
 * keeps the last good list and reports the failure per source.
 */
class SipCreatorDownloadsControllerSpec extends AnyWordSpec with Matchers with MockWSHelpers with BeforeAndAfterAll {

  override def afterAll(): Unit = shutdownHelpers()

  private val releasesHtml =
    """<a href="../">../</a>
      |<a href="sip-creator-1.4.0-macos-aarch64.dmg">sip-creator-1.4.0-macos-aarch64.dmg</a>
      |<a href="sip-creator-1.4.0.jar">sip-creator-1.4.0.jar</a>""".stripMargin

  private val snapshotsHtml =
    """<a href="sip-creator-1.4.1-SNAPSHOT-2026-12-01T101500-abc1234.jar">x</a>"""

  /** A controller over a fake download server whose releases listing answers `releasesStatus()`. */
  private def controllerWith(releasesStatus: () => Int) = {
    val ws = MockWS {
      case ("GET", url) if url.endsWith("/releases/") =>
        Action { val s = releasesStatus(); if (s == 200) Ok(releasesHtml) else Status(s)("down") }
      case ("GET", url) if url.endsWith("/snapshots/") =>
        Action(Ok(snapshotsHtml))
    }
    val c = new SipCreatorDownloadsController(ws)
    c.setControllerComponents(stubControllerComponents())
    c
  }

  private def get(c: SipCreatorDownloadsController, refresh: Boolean): JsValue =
    contentAsJson(c.getDownloads(refresh).apply(FakeRequest()))

  "getDownloads" should {
    "keep serving the last good list when a refresh fails, and say why" in {
      var status = 200
      val c = controllerWith(() => status)

      val first = get(c, refresh = false)
      (first \ "releases").as[Seq[JsValue]].map(r => (r \ "version").as[String]) shouldBe Seq("1.4.0")
      (first \ "sources" \ "releases" \ "ok").as[Boolean] shouldBe true

      status = 503
      val second = get(c, refresh = true)
      (second \ "releases").as[Seq[JsValue]] should have size 1
      (second \ "sources" \ "releases" \ "ok").as[Boolean] shouldBe false
      (second \ "sources" \ "releases" \ "error").as[String] shouldBe "HTTP 503"
      (second \ "sources" \ "releases" \ "lastSuccess").asOpt[String] shouldBe defined
      (second \ "sources" \ "snapshots" \ "ok").as[Boolean] shouldBe true

      status = 200
      val third = get(c, refresh = true)
      (third \ "sources" \ "releases" \ "ok").as[Boolean] shouldBe true
    }

    "not let a slow failed fetch overwrite a newer good one" in {
      // The first releases fetch hangs until `slow` completes, then fails; later ones answer 200.
      val slow = scala.concurrent.Promise[Result]()
      val calls = new java.util.concurrent.atomic.AtomicInteger(0)
      val ws = MockWS {
        case ("GET", url) if url.endsWith("/releases/") =>
          Action.async { if (calls.incrementAndGet() == 1) slow.future else scala.concurrent.Future.successful(Ok(releasesHtml)) }
        case ("GET", url) if url.endsWith("/snapshots/") =>
          Action(Ok(snapshotsHtml))
      }
      val c = new SipCreatorDownloadsController(ws)
      c.setControllerComponents(stubControllerComponents())

      val hanging = c.getDownloads(true).apply(FakeRequest())
      while (calls.get() < 1) Thread.sleep(10)
      get(c, refresh = true) // the newer fetch succeeds
      slow.success(Status(503)("down"))
      contentAsJson(hanging)

      val after = get(c, refresh = false)
      (after \ "releases").as[Seq[JsValue]] should have size 1
      (after \ "sources" \ "releases" \ "ok").as[Boolean] shouldBe true
    }

    "report a failure instead of an empty list when nothing was ever fetched" in {
      val c = controllerWith(() => 500)
      val json = get(c, refresh = false)
      (json \ "releases").as[Seq[JsValue]] shouldBe empty
      (json \ "sources" \ "releases" \ "ok").as[Boolean] shouldBe false
      (json \ "fallbackUrl").as[String] shouldBe "https://download.delving.io/build/sip-creator/"
    }
  }
}
