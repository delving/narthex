//===========================================================================
//    Copyright 2014 Delving B.V.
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


String.prototype.endsWith = function (suffix) {
    return this.indexOf(suffix, this.length - suffix.length) !== -1;
};

define(["angular"], function () {
    "use strict";


    var progressStates = {
        'state-harvesting': "Harvesting",
        'state-collecting': "Collecting",
        'state-adopting': "Adopting",
        'state-generating': "Generating",
        'state-splitting': "Splitting",
        'state-collating': "Collating",
        'state-processing': "Processing",
        'state-saving': "Saving",
        'state-error': "Error"
    };

    // WebSocket callbacks fire outside Angular; with many datasets they also
    // land while a digest is already running — a raw $apply then throws
    // $rootScope:inprog and the update is silently dropped (UI freezes on a
    // stale state). Apply only when no digest is in progress.
    // Status docs carry every state field that is set; one absent from the
    // message means the server removed it (enable, delete records, …).
    // angular.extend never removes keys, so clear them explicitly.
    var STATE_FIELDS = ['stateRaw', 'stateRawAnalyzed', 'stateSourced', 'stateSourceAnalyzed',
        'stateMappable', 'stateProcessable', 'stateProcessed', 'stateAnalyzed',
        'stateSaved', 'stateIncrementalSaved', 'stateDisabled'];
    function clearAbsentStates(target, message) {
        STATE_FIELDS.forEach(function (k) {
            if (message[k] === undefined) target[k] = null;
        });
    }

    function safeApply(scope, fn) {
        var phase = scope.$root && scope.$root.$$phase;
        if (phase === '$apply' || phase === '$digest') {
            fn();
        } else {
            scope.$apply(fn);
        }
    }

    var DatasetListCtrl = function ($rootScope, $scope, datasetListService, $location, pageScroll, modalAlert, $timeout, $routeParams) {

        $scope.apiPrefix = "/narthex/api/"
        $scope.enableIncrementalHarvest = $rootScope.enableIncrementalHarvest;
        $scope.uploading = false;
        $scope.datasets = [];
        $scope.percent = null;
        $scope.dropSupported = false;
        $scope.newFileOpen = false;
        $scope.newDataset = {};
        $scope.specOrNameFilter = "";
        $scope.stateFilter = "";
        $scope.socketSubscribers = {};

        // WebSocket connection state
        var socket;
        var reconnectAttempts = 0;
        var maxReconnectAttempts = 10;
        var reconnectDelay = 1000;
        var heartbeatInterval;
        var isReconnecting = false;
        var intentionallyClosed = false;

        function createWebSocket(path) {
            var protocolPrefix = ($location.$$protocol === 'https') ? 'wss:' : 'ws:';
            return new WebSocket(protocolPrefix + '//' + location.host + path);
        }

        function startHeartbeat() {
            stopHeartbeat();
            heartbeatInterval = setInterval(function() {
                if (socket && socket.readyState === WebSocket.OPEN) {
                    socket.send("ping");
                }
            }, 30000);
        }

        function stopHeartbeat() {
            if (heartbeatInterval) {
                clearInterval(heartbeatInterval);
                heartbeatInterval = null;
            }
        }

        function connectWebSocket() {
            if (isReconnecting || intentionallyClosed) {
                return;
            }

            socket = createWebSocket('/narthex/socket/dataset');

            socket.onopen = function () {
                console.log("WebSocket connected");
                socket.send("user arrived on datasets page");
                var wasReconnect = reconnectAttempts > 0;
                reconnectAttempts = 0;
                reconnectDelay = 1000;
                isReconnecting = false;

                startHeartbeat();

                safeApply($scope, function() {
                    $scope.websocketConnected = true;
                    $scope.websocketError = null;
                });

                // After reconnect, refresh state for all subscribed (expanded) datasets
                // to catch any state changes that were missed during the disconnect
                if (wasReconnect) {
                    console.log("WebSocket reconnected - refreshing subscribed datasets");
                    refreshSubscribedDatasets();
                }
            };

            socket.onmessage = function (messageReturned) {
                var message = JSON.parse(messageReturned.data);
                var callback = $scope.socketSubscribers[message.datasetSpec];
                if (callback) {
                    // Dataset is expanded - use its specific callback
                    callback(message);
                } else {
                    // Dataset is not expanded - handle update globally
                    console.debug("Handling update for collapsed dataset: " + message.datasetSpec);
                    safeApply($scope, function() {
                        // Find the dataset in the list
                        var datasetIndex = _.findIndex($scope.datasets, function(ds) {
                            return ds.datasetSpec === message.datasetSpec || ds.spec === message.datasetSpec;
                        });

                        if (datasetIndex !== -1) {
                            // Dataset exists in list - update it
                            var existingDataset = $scope.datasets[datasetIndex];

                            // Track previous state to detect harvest completion and errors
                            var previousOperation = existingDataset.currentOperation;
                            var previousAcquiredCount = existingDataset.acquiredRecordCount || existingDataset.datasetRecordCount;
                            var previousStateRaw = existingDataset.stateRaw;
                            var previousHarvestInRetry = existingDataset.harvestInRetry;

                            // If it's a lightweight dataset, merge the update
                            if (existingDataset.isLight && !existingDataset.fullDataLoaded) {
                                // Update lightweight fields
                                if (message.processedValid !== undefined) existingDataset.processedValid = message.processedValid;
                                if (message.processedInvalid !== undefined) existingDataset.processedInvalid = message.processedInvalid;
                                if (message.datasetRecordCount !== undefined) existingDataset.recordCount = message.datasetRecordCount;

                                // Update all state timestamps (including disabled and intermediate states)
                                ['stateDisabled', 'stateEmpty', 'stateRaw', 'stateRawAnalyzed', 'stateSourced',
                                 'stateMappable', 'stateProcessable', 'stateAnalyzed', 'stateProcessed',
                                 'stateSaved', 'stateIncrementalSaved', 'stateInError'].forEach(function(stateProp) {
                                    if (message[stateProp] !== undefined) {
                                        existingDataset[stateProp] = message[stateProp];
                                    }
                                });

                                // Update delimiter fields
                                if (message.delimitersSet !== undefined) existingDataset.delimitersSet = message.delimitersSet;
                                if (message.recordRoot !== undefined) existingDataset.recordRoot = message.recordRoot;
                                if (message.uniqueId !== undefined) existingDataset.uniqueId = message.uniqueId;

                                // Update operation status fields
                                var operationChanged = false;
                                if (message.currentOperation !== undefined) {
                                    operationChanged = existingDataset.currentOperation !== message.currentOperation;
                                    existingDataset.currentOperation = message.currentOperation;
                                }
                                if (message.operationStatus !== undefined) existingDataset.operationStatus = message.operationStatus;
                                // Update error fields - clear them when absent from message
                                existingDataset.errorMessage = message.errorMessage || null;
                                // Status document fields (Phase C1/C3)
                                if (message.phase !== undefined) existingDataset.phase = message.phase;
                                if (message.actions !== undefined) existingDataset.actions = message.actions;
                                if (message.run !== undefined) existingDataset.run = message.run;
                                if (message.lastStep !== undefined) existingDataset.lastStep = message.lastStep;
                                if (message.error !== undefined) existingDataset.error = message.error;
                                if (message.counts !== undefined) existingDataset.counts = message.counts;
                                existingDataset.errorTime = message.errorTime || null;
                                existingDataset.datasetErrorMessage = message.datasetErrorMessage || null;
                                existingDataset.datasetErrorTime = message.datasetErrorTime || null;

                                // Re-decorate to update computed properties
                                $scope.decorateDatasetLight(existingDataset);

                                // If operation started or completed, update active count immediately
                                if (operationChanged) {
                                    $scope.updateActiveDatasets();
                                }
                            } else {
                                // Full dataset - merge update into existing object to preserve UI state
                                var operationChanged = existingDataset.currentOperation !== message.currentOperation;
                                // Use angular.extend to merge properties without replacing the object
                                angular.extend(existingDataset, message);
                                // Clear error fields when absent from message (extend won't remove old keys)
                                if (!message.datasetErrorMessage) existingDataset.datasetErrorMessage = null;
                                if (!message.datasetErrorTime) existingDataset.datasetErrorTime = null;
                                if (!message.errorMessage) existingDataset.errorMessage = null;
                                if (!message.currentOperation) existingDataset.currentOperation = null;
                                if (!message.operationStatus) existingDataset.operationStatus = null;
                                clearAbsentStates(existingDataset, message);
                                // Re-decorate to update computed properties
                                $scope.decorateDataset(existingDataset);

                                // If operation started or completed, update active count immediately
                                if (operationChanged) {
                                    $scope.updateActiveDatasets();
                                }
                            }

                            // Update state counters
                            $scope.updateDatasetStateCounter();

                            // Check for zero-record harvest completion
                            // Detection: stateRaw just changed from null to a value, with no acquiredRecordCount
                            var stateRawJustSet = !previousStateRaw && existingDataset.stateRaw;
                            var noRecordsAcquired = !existingDataset.acquiredRecordCount || existingDataset.acquiredRecordCount === 0;
                            var notSourced = !existingDataset.stateSourced;

                            if (stateRawJustSet && noRecordsAcquired && notSourced) {
                                modalAlert.confirm(
                                    "Sample Harvest: 0 Records",
                                    "The endpoint returned 0 records. This may indicate:\n\n" +
                                    "• Incorrect harvest URL\n" +
                                    "• Empty source\n" +
                                    "• Authentication required\n\n" +
                                    "Do you want to reset the record counts to 0?",
                                    function() {
                                        // User clicked "Yes" - reset counts via API call
                                        datasetListService.command(existingDataset.datasetSpec, "reset counts");
                                    }
                                );
                            }

                            // Check for harvest error (entered retry mode)
                            var justEnteredRetry = !previousHarvestInRetry && existingDataset.harvestInRetry;
                            if (justEnteredRetry && existingDataset.harvestRetryMessage) {
                                modalAlert.alert(
                                    "Harvest Error",
                                    "The harvest failed with error:\n\n" + existingDataset.harvestRetryMessage +
                                    "\n\nThe system will automatically retry. You can also check the harvest configuration."
                                );
                            }
                        } else {
                            // Dataset not in current list (might be filtered out)
                            console.debug("Dataset " + message.datasetSpec + " not in current view");
                        }
                    });
                }
            };

            socket.onerror = function (error) {
                console.error("WebSocket error:", error);
                safeApply($scope, function() {
                    $scope.websocketConnected = false;
                });
            };

            socket.onclose = function (event) {
                console.log("WebSocket closed:", event.code, event.reason);
                stopHeartbeat();

                safeApply($scope, function() {
                    $scope.websocketConnected = false;
                });

                if (intentionallyClosed) {
                    return;
                }

                if (reconnectAttempts < maxReconnectAttempts) {
                    isReconnecting = true;
                    reconnectAttempts++;
                    var delay = Math.min(reconnectDelay * Math.pow(2, reconnectAttempts - 1), 30000);
                    console.log("Reconnecting in " + delay + "ms (attempt " + reconnectAttempts + "/" + maxReconnectAttempts + ")");

                    setTimeout(function() {
                        isReconnecting = false;
                        connectWebSocket();
                    }, delay);
                } else {
                    console.error("Max reconnection attempts reached");
                    safeApply($scope, function() {
                        $scope.websocketError = "Connection lost. Please refresh the page.";
                    });
                }
            };
        }

        $scope.websocketConnected = false;
        connectWebSocket();

        $scope.$on('$destroy', function () {
            intentionallyClosed = true;
            stopHeartbeat();
            if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send("user left datasets page");
                socket.close();
            }
            reconnectAttempts = maxReconnectAttempts;
        });

        $scope.subscribe = function (spec, callback) {
            $scope.socketSubscribers[spec] = callback;
        };

        $scope.unsubscribe = function (spec) {
            $scope.socketSubscribers[spec] = undefined;
        };

        /**
         * After WebSocket reconnect, refresh state for all subscribed datasets.
         * This catches any state transitions (e.g. analyze/process completing)
         * that were missed while the WebSocket was disconnected.
         */
        function refreshSubscribedDatasets() {
            var specs = Object.keys($scope.socketSubscribers).filter(function(spec) {
                return $scope.socketSubscribers[spec]; // filter out undefined entries
            });
            specs.forEach(function(spec) {
                console.log("Refreshing state for subscribed dataset: " + spec);
                datasetListService.datasetInfo(spec).then(function(freshData) {
                    var callback = $scope.socketSubscribers[spec];
                    if (callback) {
                        // Trigger the subscriber callback with fresh state (same as WebSocket message)
                        callback(freshData);
                    }
                    // Also update the dataset in the list
                    var idx = _.findIndex($scope.datasets, function(ds) {
                        return ds.datasetSpec === spec || ds.spec === spec;
                    });
                    if (idx !== -1) {
                        angular.extend($scope.datasets[idx], freshData);
                        if ($scope.datasets[idx].isLight) {
                            $scope.decorateDatasetLight($scope.datasets[idx]);
                        } else {
                            $scope.decorateDataset($scope.datasets[idx]);
                        }
                    }
                    $scope.updateDatasetStateCounter();
                });
            });
            // Also refresh the full dataset list state counters
            $scope.updateActiveDatasets();
        }

        function checkNewEnabled() {
            if ($scope.newDataset.specTyped)
                $scope.newDataset.spec = $scope.newDataset.specTyped.trim().replace(/\W+/g, "-").replace(/[-_]+/g, "-").toLowerCase();
            else
                $scope.newDataset.spec = "";
            $scope.newDataset.enabled = $scope.newDataset.spec.length && $scope.newDataset.character;
        }

        $scope.$watch("newDataset.specTyped", checkNewEnabled);
        $scope.$watch("newDataset.character", checkNewEnabled);
	
        /********************************************************************/	
        /* dataset filtering                                                */	
        /********************************************************************/	
	
        // Helper: check if dataset matches spec/name filter
        function matchesSpecFilter(ds, filter) {
            if (!filter) {
                return true;
            }
            var specMatches = ds.datasetSpec && ds.datasetSpec.toLowerCase().indexOf(filter) >= 0;
            var nameMatches = ds.datasetName && ds.datasetName.toLowerCase().indexOf(filter) >= 0;
            return specMatches || nameMatches;
        }	
	
        // Helper: check if dataset matches state filter
        function matchesStateFilter(ds, filter) {
            if (!filter) {
                return true;
            } else if (filter === 'stateWorking') {
                return ds.isProcessing === true || ds.isSaving === true;
            } else if (filter === 'stateQueued') {
                // Exclude datasets that are processing/saving (they've moved past queued state)
                return ds.isQueued === true && !ds.isProcessing && !ds.isSaving;
            } else if (filter === 'stateRetry') {
                return ds.inRetry === true && !ds.isProcessing && !ds.isSaving && !ds.isQueued;
            } else if (filter === 'stateEmpty') {
                return ds.empty;
            } else if (filter === 'stateIndexWarning') {
                return ds.indexWarning === true;
            } else {
                var currentState = ds.stateCurrentForFilter || ds.stateCurrent;
                return currentState.name === filter;
            }
        }

        // Unified filter: applies BOTH filters atomically to prevent flickering
        function applyAllFilters(ds) {
            var specFilter = $scope.specOrNameFilter ? $scope.specOrNameFilter.trim().toLowerCase() : '';
            var stateFilter = $scope.stateFilter;
            ds.visible = matchesSpecFilter(ds, specFilter) && matchesStateFilter(ds, stateFilter);
        }

        // Apply all filters to all datasets
        function applyFiltersToAll() {
            _.each($scope.datasets, applyAllFilters);
        }	
	
        $scope.datasetListOrder = function (orderBy) {	
            switch (orderBy) {	
                case "state":	
                    $scope.datasets = _.sortBy($scope.datasets, function (ds) {return ds.stateCurrent.name});	
                    $scope.currentSortOrder = orderBy;	
                    break;	
                case "lastmodified":	
                    $scope.datasets = _.sortBy($scope.datasets, function (ds) {return ds.stateCurrent.date}).reverse();	
                    $scope.currentSortOrder = orderBy;	
                    break;	
                case "lastchecked":
                    // ISO strings sort chronologically; never-checked sets ('') end last after reverse
                    $scope.datasets = _.sortBy($scope.datasets, function (ds) {return ds.harvestPreviousTime || ''}).reverse();
                    $scope.currentSortOrder = orderBy;
                    break;
                default:	
                    $scope.datasets = _.sortBy($scope.datasets, 'datasetSpec');	
                    $scope.currentSortOrder = 'spec';	
                    break;	
            }	
            //console.log($scope.datasets)	
        };	
	
        $scope.setStateFilter = function(state){
            $scope.stateFilter = state;
            //filterDatasetByState(ds)
        };

        // Filter breadcrumb functions
        $scope.hasActiveFilters = function() {
            return ($scope.currentSortOrder && $scope.currentSortOrder !== 'spec') ||
                   $scope.stateFilter ||
                   $scope.specOrNameFilter;
        };

        $scope.getOrderLabel = function(order) {
            var labels = {
                'spec': 'Spec',
                'state': 'State',
                'lastmodified': 'Date last modified',
                'lastchecked': 'Last checked'
            };
            return labels[order] || order;
        };

        $scope.getStateLabel = function(state) {
            var stateObj = _.find($scope.datasetStates, {name: state});
            return stateObj ? stateObj.label : state;
        };

        $scope.clearOrderFilter = function() {
            $scope.datasetListOrder('spec'); // Reset to default
        };

        $scope.clearStateFilter = function() {
            $scope.stateFilter = '';
        };

        $scope.clearSpecFilter = function() {
            $scope.specOrNameFilter = '';
        };

        $scope.clearAllFilters = function() {
            $scope.clearOrderFilter();
            $scope.clearStateFilter();
            $scope.clearSpecFilter();
        };

        $scope.datasetVisibleFilter = function (ds) {
            return ds.visible;
        };	
	
        $scope.$watch("specOrNameFilter", applyFiltersToAll);

        $scope.$watch("stateFilter", applyFiltersToAll);	


        datasetListService.listPrefixes().then(function (prefixes) {
            $scope.characters = _.map(prefixes, function (prefix) {
                // for each prefix we should be able to accept a pre-mapped file
                return {
                    title: "Mapped to '" + prefix.toUpperCase() + "' format",
                    code: "character-mapped",
                    prefix: prefix
                };
            });
            if ($scope.characters.length == 1) {
                $scope.newDataset.character = $scope.characters[0];
            }
        });

        $scope.nonEmpty = function (obj) {
            return !_.isEmpty(obj)
        };

        $scope.isEmpty = function (obj) {
            return _.isEmpty(obj)
        };

        $scope.cancelNewFile = function () {
            $scope.newFileOpen = false;
        };

        $scope.setDropSupported = function () {
            $scope.dropSupported = true;
        };

        $scope.datasetStates = [
            {name: 'stateActive', label: 'Active', count: 0},
            {name: 'stateWorking', label: 'Working', count: 0},
            {name: 'stateQueued', label: 'Queued', count: 0},
            {name: 'stateEmpty', label: 'Empty', count: 0},
            {name: 'stateReadyToHarvest', label: 'Ready to Harvest', count: 0},
            {name: 'stateDisabled', label: 'Disabled', count: 0},
            {name: 'stateDepublished', label: 'Empty (depublished)', count: 0},
            {name: 'stateRaw', label: 'Raw', count: 0},
            {name: 'stateRawAnalyzed', label: 'Raw analyzed', count: 0},
            {name: 'stateSourced', label: 'Sourced', count: 0},
            {name: 'stateSourceAnalyzed', label: 'Source analyzed', count: 0},
            {name: 'stateMappable', label: 'Mappable', count: 0},
            {name: 'stateProcessable', label: 'Processable', count: 0},
            {name: 'stateInError', label: 'In error', count: 0},
            {name: 'stateProcessed', label: 'Processed', count: 0},
            {name: 'stateAnalyzed', label: 'Analyzed', count: 0},
            {name: 'stateSaved', label: 'Saved', count: 0},
            {name: 'stateIncrementalSaved', label: 'Incremental Saved', count: 0}
        ];

        /**
         * The status badge shows the LAST pipeline step: state timestamps
         * are artifact/run times (Phase A4b), so the newest one is the most
         * recent thing that happened to the dataset. Capability decisions
         * (which actions are valid) use the backend's lattice instead.
         */
        function pickCurrentState(states) {
            // Disabled trumps artifact recency — a disabled dataset must
            // read Disabled, not whatever artifact happens to be newest.
            var disabled = _.find(states, function (s) { return s.name === 'stateDisabled'; });
            if (disabled) return disabled;
            // On a tie the later pipeline step wins (states are in pipeline
            // order): after Make SIP, Processable carries the SIP's own mtime,
            // and _.max kept the first, Mappable (#3572).
            var cur = _.reduce(states, function (best, state) {
                return (!best || state.date >= best.date) ? state : best;
            }, undefined);
            return (cur && cur.name) ? cur : undefined;
        }

        /**
         * Phase C1: workflow buttons render only when the backend's
         * affordance function offers the action. Tolerant of payloads from
         * before C1 (no actions field -> old behavior, button shows).
         */
        /**
         * A state block is shown only up to the current pipeline position:
         * during a run that's the running stage's output, otherwise the
         * lastStep. Downstream blocks describe artifacts about to be
         * superseded (or stale) and would offer nothing actionable.
         */
        var stepRank = {raw: 0, raw_analyzed: 1, sourced: 2, source_analyzed: 3, sip: 4,
            mapping: 5, processed: 6, analyzed: 7, saved: 8, incremental_saved: 8};
        var blockRank = {stateRaw: 0, stateRawAnalyzed: 1, stateSourced: 2, stateSourceAnalyzed: 3,
            stateMappable: 4, stateProcessable: 5, stateProcessed: 6, stateAnalyzed: 7,
            stateSaved: 8, stateIncrementalSaved: 8};
        var stageRank = {harvest: 2, generate_sip: 4, process: 6, analyze: 7, save: 8, reconcile: 8};
        $scope.showBlock = function (dataset, blockName) {
            if (!dataset[blockName]) return false;
            // Disabled: pipeline blocks are dormant — only the Disabled
            // block (rendered separately) with its Enable action applies.
            if (dataset.stateDisabled) return false;
            var pos;
            var running = (dataset.phase === 'running' || dataset.isActive) && dataset.run && dataset.run.stage;
            if (running) {
                pos = stageRank[dataset.run.stage];
            }
            if (pos === undefined && dataset.lastStep) pos = stepRank[dataset.lastStep];
            if (pos === undefined) return true; // no info: old behavior
            // Idle: also show the NEXT pipeline block — it carries the action
            // that advances the dataset (Processable's "process" right after
            // make-sip). Capping at lastStep made advancing impossible.
            var limit = running ? pos : pos + 1;
            return blockRank[blockName] <= limit;
        };

        /**
         * C2b: activity flags derived from the status document. Called from
         * both decorates (websocket pushes) and the header poll.
         */
        function applyActivityFlags(ds) {
            var stage = ds.run && ds.run.stage;
            ds.isSaving = ds.phase === 'running' && (stage === 'save' || stage === 'reconcile');
            ds.isProcessing = ds.phase === 'running' && !ds.isSaving;
            ds.isQueued = ds.phase === 'queued';
            ds.isActive = ds.phase === 'running';
            if (ds.isProcessing) { ds.activityStatus = 'processing'; }
            else if (ds.isSaving) { ds.activityStatus = 'saving'; }
            else if (ds.isQueued) { ds.activityStatus = 'queued'; }
            else { ds.activityStatus = null; ds.activityTrigger = null; }
        }

        $scope.hasAction = function (dataset, action) {
            // The backend curates actions for every phase; while a job runs
            // or waits in the queue it offers only cancel.
            return !dataset.actions || dataset.actions.indexOf(action) >= 0;
        };

        /**
         * Decorate a dataset with minimal info (for collapsed view).
         * Used with lightweight dataset list.
         */
        $scope.decorateDatasetLight = function (dataset) {
            // Map lightweight property names to template property names
            decorateIndexWarning(dataset);
            dataset.datasetSpec = dataset.spec;
            dataset.datasetName = dataset.name;
            dataset.datasetRecordCount = dataset.recordCount;

            dataset.states = [];
            dataset.isLight = true; // Flag to indicate this is lightweight data
            dataset.fullDataLoaded = false;

            // Initialize dataset.edit for lightweight datasets
            // This is needed because DatasetEntryCtrl watches dataset.edit
            dataset.edit = angular.copy(dataset);

            // Process state timestamps from light data
            var stateVisible = false;
            _.forEach(
                $scope.datasetStates,
                function (state) {
                    var time = dataset[state.name];
                    if (time) {
                        stateVisible = true;
                        // Check if time is a string (raw timestamp) or already an object (already parsed)
                        if (typeof time === 'string') {
                            var dt = time.split('T');
                            dataset.states.push({"name": state.name, "date": Date.parse(time)});
                            dataset[state.name] = {
                                d: dt[0],
                                t: dt[1].split('+')[0],
                                dt: dt
                            };
                        } else {
                            // Already parsed, just update states array
                            dataset.states.push({"name": state.name, "date": Date.parse(time.d + 'T' + time.t)});
                        }
                    }
                }
            );

            if (!stateVisible) {
                dataset.empty = true;
            }

            dataset.stateCurrent = pickCurrentState(dataset.states);
            applyActivityFlags(dataset);

            // Check if delimiters are valid (set after the latest analysis)
            // States that indicate delimiters have been set (you can't reach these without valid delimiters)
            var statesBeyondDelimit = ['stateSourced', 'stateMappable', 'stateProcessable',
                                       'stateProcessed', 'stateSaved', 'stateIncrementalSaved'];
            var rawAnalyzedState = _.find(dataset.states, function(s) { return s.name === 'stateRawAnalyzed'; });
            // Only count past-delimit states if they're NEWER than stateRawAnalyzed (i.e., current workflow run)
            var hasProgressedPastDelimit = _.some(dataset.states, function(s) {
                if (!_.contains(statesBeyondDelimit, s.name)) return false;
                // If re-analyzed, past states are stale - only valid if newer than rawAnalyzed
                return !rawAnalyzedState || s.date > rawAnalyzedState.date;
            });

            if (hasProgressedPastDelimit) {
                // Dataset has progressed past delimit stage in current workflow
                dataset.delimitersValid = true;
            } else if (dataset.delimitersSet) {
                // Check if delimitersSet is newer than stateRawAnalyzed
                var delimDate = new Date(dataset.delimitersSet);
                if (rawAnalyzedState) {
                    dataset.delimitersValid = delimDate.getTime() > rawAnalyzedState.date;
                } else {
                    dataset.delimitersValid = true;
                }
            } else {
                dataset.delimitersValid = false;
            }

            if (_.isEmpty(dataset.states)) {
                // Check if delimiters are valid - this means dataset is ready to harvest
                if (dataset.delimitersValid) {
                    dataset.stateCurrent = {"name": "stateReadyToHarvest", "date": Date.now()};
                } else {
                    dataset.stateCurrent = {"name": "stateEmpty", "date": Date.now()};
                }
            }

            // Check for error state: run-derived (Phase C3, dataset.error from
            // the status document) or the legacy errorMessage prop
            if (dataset.error && dataset.error.message && !dataset.errorMessage) {
                dataset.errorMessage = (dataset.error.stage ? dataset.error.stage + ': ' : '') + dataset.error.message;
            }
            if (dataset.errorMessage) {
                dataset.stateCurrent = {"name": "stateInError", "date": Date.now()};
            }

            // Fully depublished (empty at source): clearer badge than the
            // kept mapping's Processable. Cleared server-side when records
            // reappear upstream.
            if (dataset.depublishedAt && !dataset.stateSourced) {
                dataset.stateCurrent = {"name": "stateDepublished", "date": Date.parse(dataset.depublishedAt)};
            }

            // Disabled state takes precedence, BUT ignore stale disabled state
            // If any workflow state is >1 day newer than stateDisabled, consider it re-enabled
            if (dataset.stateDisabled) {
                // Get the parsed disabled date from states array (stateDisabled is already converted to object)
                var disabledState = _.find(dataset.states, function(s) { return s.name === 'stateDisabled'; });
                var disabledDate = disabledState ? disabledState.date : 0;
                var oneDayMs = 24 * 60 * 60 * 1000;
                var isStaleDisabled = _.some(dataset.states, function(s) {
                    return s.name !== 'stateDisabled' && s.date > (disabledDate + oneDayMs);
                });

                if (!isStaleDisabled) {
                    dataset.stateCurrent = {"name": "stateDisabled", "date": disabledDate};
                }
            }

            // Parse retry status (for lightweight datasets)
            dataset.inRetry = dataset.harvestInRetry === true || dataset.harvestInRetry === 'true';
            dataset.retryCount = parseInt(dataset.harvestRetryCount) || 0;
            dataset.retryMessage = dataset.harvestRetryMessage || '';

            // Calculate next retry time
            if (dataset.inRetry && dataset.harvestLastRetryTime) {
                var lastRetry = new Date(dataset.harvestLastRetryTime);
                var retryIntervalMinutes = ($scope.narthexConfig && $scope.narthexConfig.retryIntervalMinutes) || 60;
                var retryIntervalMs = retryIntervalMinutes * 60 * 1000;
                var nextRetry = new Date(lastRetry.getTime() + retryIntervalMs);
                var now = new Date();
                var diffMs = nextRetry - now;
                dataset.nextRetryMinutes = Math.max(0, Math.round(diffMs / 60000));
            }

            applyAllFilters(dataset);
            return dataset;
        };

        $scope.decorateDataset = function (dataset) {
            decorateIndexWarning(dataset);
            // Initialize error handling properties with defaults if not present
            // Must do this BEFORE copying to ensure dataset and dataset.edit match
            if (!dataset.harvestContinueOnError) {
                dataset.harvestContinueOnError = 'false';
            }
            // harvestDateOnly is BoolField → arrives as real boolean from WebSocket;
            // checkbox uses string convention. Normalize to string so ng-true-value
            // strict equality matches.
            dataset.harvestDateOnly = (dataset.harvestDateOnly === true || dataset.harvestDateOnly === 'true') ? 'true' : 'false';
            if (!dataset.harvestErrorThreshold) {
                dataset.harvestErrorThreshold = 10;
            } else {
                // Backend returns as string, but <input type="number"> needs a number
                dataset.harvestErrorThreshold = parseInt(dataset.harvestErrorThreshold, 10);
            }

            // Parse retry status
            dataset.inRetry = dataset.harvestInRetry === 'true';
            dataset.retryCount = parseInt(dataset.harvestRetryCount) || 0;
            dataset.retryMessage = dataset.harvestRetryMessage || '';

            // Calculate next retry time
            if (dataset.inRetry && dataset.harvestLastRetryTime) {
                var lastRetry = new Date(dataset.harvestLastRetryTime);
                var retryIntervalMinutes = ($scope.narthexConfig && $scope.narthexConfig.retryIntervalMinutes) || 60;
                var retryIntervalMs = retryIntervalMinutes * 60 * 1000;
                var nextRetry = new Date(lastRetry.getTime() + retryIntervalMs);
                var now = new Date();
                var diffMs = nextRetry - now;
                dataset.nextRetryMinutes = Math.max(0, Math.round(diffMs / 60000));
            }

            // Normalize mapping source properties (handle both JSON-LD formats)
            // The JSON-LD may use full URIs or local names, so check both
            var nxPrefix = 'http://schemas.delving.eu/narthex/terms/';
            dataset.mappingSource = dataset.datasetMappingSource ||
                                    dataset[nxPrefix + 'datasetMappingSource'] ||
                                    dataset.mappingSource;
            dataset.defaultMappingPrefix = dataset.datasetDefaultMappingPrefix ||
                                           dataset[nxPrefix + 'datasetDefaultMappingPrefix'] ||
                                           dataset.defaultMappingPrefix;
            dataset.defaultMappingName = dataset.datasetDefaultMappingName ||
                                         dataset[nxPrefix + 'datasetDefaultMappingName'] ||
                                         dataset.defaultMappingName;
            dataset.defaultMappingVersion = dataset.datasetDefaultMappingVersion ||
                                            dataset[nxPrefix + 'datasetDefaultMappingVersion'] ||
                                            dataset.defaultMappingVersion;

            dataset.edit = angular.copy(dataset);

            dataset.states = [];
            dataset.fullDataLoaded = true; // Mark as having full data
//            if (dataset.character) dataset.prefix = info.character.prefix;
//            split the states into date and time
            var stateVisible = false;
            _.forEach(
                $scope.datasetStates,
                function (state) {
                    var time = dataset[state.name];
                    if (time) {
                        stateVisible = true;
                        // Check if time is a string (raw timestamp) or already an object (already parsed)
                        if (typeof time === 'string') {
                            var dt = time.split('T');
                            dataset.states.push({"name": state.name, "date": Date.parse(time)});
                            dataset[state.name] = {
                                d: dt[0],
                                t: dt[1].split('+')[0],
                                dt: dt
                            };
                        } else {
                            // Already parsed, just update states array
                            dataset.states.push({"name": state.name, "date": Date.parse(time.d + 'T' + time.t)});
                        }
                    }
                }
            );
            if (!stateVisible) {
                dataset.empty = true;
            };
            dataset.stateCurrent = pickCurrentState(dataset.states);
            applyActivityFlags(dataset);

            // Check if delimiters are valid (set after the latest analysis)
            // States that indicate delimiters have been set (you can't reach these without valid delimiters)
            var statesBeyondDelimit = ['stateSourced', 'stateMappable', 'stateProcessable',
                                       'stateProcessed', 'stateSaved', 'stateIncrementalSaved'];
            var rawAnalyzedState = _.find(dataset.states, function(s) { return s.name === 'stateRawAnalyzed'; });
            // Only count past-delimit states if they're NEWER than stateRawAnalyzed (i.e., current workflow run)
            var hasProgressedPastDelimit = _.some(dataset.states, function(s) {
                if (!_.contains(statesBeyondDelimit, s.name)) return false;
                // If re-analyzed, past states are stale - only valid if newer than rawAnalyzed
                return !rawAnalyzedState || s.date > rawAnalyzedState.date;
            });

            if (hasProgressedPastDelimit) {
                // Dataset has progressed past delimit stage in current workflow
                dataset.delimitersValid = true;
            } else if (dataset.delimitersSet) {
                // Check if delimitersSet is newer than stateRawAnalyzed
                var delimDate = new Date(dataset.delimitersSet);
                if (rawAnalyzedState) {
                    dataset.delimitersValid = delimDate.getTime() > rawAnalyzedState.date;
                } else {
                    dataset.delimitersValid = true;
                }
            } else {
                dataset.delimitersValid = false;
            }

            if (_.isEmpty(dataset.states)) {
                // Check if delimiters are valid - this means dataset is ready to harvest
                if (dataset.delimitersValid) {
                    dataset.stateCurrent = {"name": "stateReadyToHarvest", "date": Date.now()};
                } else {
                    dataset.stateCurrent = {"name": "stateEmpty", "date": Date.now()};
                }
            }
            // Run-derived error (Phase C3) or the legacy error props
            if (dataset.error && dataset.error.message && !dataset.errorMessage && !dataset.datasetErrorMessage) {
                dataset.errorMessage = (dataset.error.stage ? dataset.error.stage + ': ' : '') + dataset.error.message;
            }
            if (dataset.datasetErrorMessage || dataset.errorMessage) {
                dataset.stateCurrent = {"name": "stateInError", "date": Date.now()};
            }
            // Fully depublished (empty at source): clearer badge than the
            // kept mapping's Processable. Cleared server-side when records
            // reappear upstream.
            if (dataset.depublishedAt && !dataset.stateSourced) {
                dataset.stateCurrent = {"name": "stateDepublished", "date": Date.parse(dataset.depublishedAt)};
            }

            // Disabled state takes precedence, BUT ignore stale disabled state
            // If any workflow state is >1 day newer than stateDisabled, consider it re-enabled
            if (dataset.stateDisabled) {
                // Get the parsed disabled date from states array (stateDisabled is already converted to object)
                var disabledState = _.find(dataset.states, function(s) { return s.name === 'stateDisabled'; });
                var disabledDate = disabledState ? disabledState.date : 0;
                var oneDayMs = 24 * 60 * 60 * 1000;
                var isStaleDisabled = _.some(dataset.states, function(s) {
                    return s.name !== 'stateDisabled' && s.date > (disabledDate + oneDayMs);
                });

                if (!isStaleDisabled) {
                    dataset.stateCurrent = {"name": "stateDisabled", "date": disabledDate};
                }
            }
            //console.log(dataset, dataset.stateCurrent, dataset.states, dataset.datasetErrorMessage)
            // showCounters removed from html: todo: remove?
            dataset.showCounters = _.some(dataset.states, function (state) {
               return state.name == 'stateProcessed' || state.name == 'stateIncrementalSaved';
            });
            dataset.showMapTerms = _.some(dataset.states, function (state) {
                return state.name == 'stateProcessed' || state.name == 'stateIncrementalSaved';
            });
            applyAllFilters(dataset);
            return dataset;
        };

        /**
         * Load full dataset details when expanding.
         * Only fetches if not already loaded.
         */
        $scope.expandDataset = function (dataset) {
            if (dataset.fullDataLoaded) {
                return; // Already have full data
            }

            // Fetch full dataset info
            datasetListService.datasetInfo(dataset.spec).then(function (fullData) {
                // Merge full data into the light dataset object
                angular.extend(dataset, fullData);
                // Mark as fully loaded so WebSocket updates don't overwrite with light data
                dataset.fullDataLoaded = true;
                dataset.isLight = false;
                // Re-decorate with full data
                $scope.decorateDataset(dataset);
            });
        };

        $scope.fetchDatasetList = function () {
            // Deep-link (?dataset=spec): filter to it so the row is visible,
            // expanded (DatasetEntryCtrl checks $routeParams) and on screen.
            $scope.specOrNameFilter = $routeParams.dataset || "";
            // Use lightweight endpoint for faster initial load
            datasetListService.listDatasetsLight().then(function (array) {
                _.forEach(array, $scope.decorateDatasetLight);
                $scope.datasets = array;
                $scope.updateDatasetStateCounter();

                // Scroll to dataset if specified in URL parameter (from Index Stats / Trends)
                if ($routeParams.dataset) {
                    $timeout(function() {
                        var elementId = 'dataset-' + $routeParams.dataset;
                        var element = document.getElementById(elementId);
                        if (element) {
                            element.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            // Add highlight effect
                            element.classList.add('highlight-dataset');
                            $timeout(function() {
                                element.classList.remove('highlight-dataset');
                            }, 2000);
                        }
                    }, 100);
                }
            });
        };

        $scope.fetchDatasetList();
        // if the url contains a hash with the dataset name, then be so nice as to scroll right to it.
        if($location.hash()){
            pageScroll.scrollTo({hash: $location.hash()});
        }

        // Track active datasets from server
        $scope.activeDatasets = {
            processing: [],
            saving: [],
            queued: [],
            queueLength: 0,
            availableSlots: 0,
            total: 0
        };

        // Completion stats for observability
        $scope.completionStats = null;
        $scope.completionDetails = [];
        $scope.uniqueDatasets24h = 0;
        $scope.showStatsPanel = false;

        $scope.toggleStatsPanel = function() {
            $scope.showStatsPanel = !$scope.showStatsPanel;
        };

        $scope.refreshStats = function() {
            datasetListService.listActiveDatasets().then(function(data) {
                $scope.completionStats = data.completionStats;
            });
        };

        $scope.updateActiveDatasets = function () {
            datasetListService.listActiveDatasets().then(function (data) {
                // Calculate total (processing + saving + queued)
                data.total = (data.processing || []).length +
                             (data.saving || []).length +
                             (data.queued || []).length;
                $scope.activeDatasets = data;

                // Update completion stats from response
                if (data.completionStats) {
                    $scope.completionStats = data.completionStats;
                }

                // Update completion details and calculate unique datasets
                if (data.completionDetails) {
                    $scope.completionDetails = data.completionDetails;
                    // Calculate unique datasets
                    var seen = {};
                    data.completionDetails.forEach(function(op) {
                        seen[op.spec] = true;
                    });
                    $scope.uniqueDatasets24h = Object.keys(seen).length;
                }

                // Build lookup maps for quick access
                var processingSet = {};
                var savingSet = {};
                var queuedMap = {};

                (data.processing || []).forEach(function(spec) {
                    processingSet[spec] = true;
                });
                (data.saving || []).forEach(function(spec) {
                    savingSet[spec] = true;
                });
                (data.queued || []).forEach(function(q) {
                    queuedMap[q.spec] = { trigger: q.trigger, position: q.position };
                });

                // C2b: per-row activity comes from the STATUS DOCUMENT
                // (phase + run.stage), not this endpoint — the endpoint only
                // enriches queued rows with their trigger.
                _.forEach($scope.datasets, function (ds) {
                    var spec = ds.datasetSpec;
                    applyActivityFlags(ds);
                    if (ds.isQueued && queuedMap[spec]) {
                        ds.activityTrigger = queuedMap[spec].trigger;
                        if (!ds.queuePosition) ds.queuePosition = queuedMap[spec].position;
                    }

                    // If dataset is active or queued, override stateCurrent for filtering
                    // Keep stable timestamp to prevent list reordering on every poll
                    if (ds.isActive || ds.isQueued) {
                        // Only set new timestamp if dataset just became active
                        if (!ds.stateCurrentForFilter || ds.stateCurrentForFilter.name !== 'stateActive') {
                            ds.stateCurrentForFilter = {name: 'stateActive', date: Date.now()};
                        }
                        // else: keep existing stateCurrentForFilter to maintain stable sort order
                    } else {
                        ds.stateCurrentForFilter = ds.stateCurrent;
                    }
                });

                $scope.updateDatasetStateCounter();

                // Re-apply all filters to update visibility after state changes
                applyFiltersToAll();
            });
        };

        // Cancel a queued operation
        $scope.cancelQueuedOperation = function(spec) {
            datasetListService.cancelQueuedOperation(spec).then(function(response) {
                if (response.data && response.data.success) {
                    // Immediately update the UI
                    $scope.updateActiveDatasets();
                }
            });
        };

        // Interrupt a processing/saving operation
        $scope.interruptOperation = function(spec) {
            modalAlert.confirm("Interrupt Operation", "Interrupt processing for this dataset?", function() {
                datasetListService.command(spec, "interrupt").then(function() {
                    $scope.updateActiveDatasets();
                });
            });
        };

        // Poll for active datasets every 5 seconds
        $scope.updateActiveDatasets();
        var activeDatasetsInterval = setInterval(function () {
            $scope.updateActiveDatasets();
        }, 5000);

        // Poll for subscribed (expanded) dataset state every 15 seconds as WebSocket fallback.
        // This catches state transitions missed due to brief WebSocket disconnects.
        var subscribedRefreshInterval = setInterval(function () {
            if (!$scope.websocketConnected) {
                // WebSocket is down - refresh subscribed datasets via HTTP
                refreshSubscribedDatasets();
            }
        }, 15000);

        // Index stats alert badge (wrong count + not indexed)
        $scope.indexStatsAlertCount = 0;
        $scope.updateIndexStatsAlertCount = function () {
            datasetListService.getIndexStatsWrongCount().then(function (data) {
                $scope.indexStatsAlertCount = data.totalAlerts || 0;
            }).catch(function () {
                // Silently ignore errors for badge polling
            });
        };

        // Poll for alert count every 5 minutes (less frequent than active datasets)
        $scope.updateIndexStatsAlertCount();
        var alertCountInterval = setInterval(function () {
            $scope.updateIndexStatsAlertCount();
        }, 300000); // 5 minutes

        // Clean up intervals on scope destruction
        $scope.$on('$destroy', function () {
            clearInterval(activeDatasetsInterval);
            clearInterval(subscribedRefreshInterval);
            clearInterval(alertCountInterval);
        });

        $scope.updateDatasetList = function (dataset) {
            $scope.datasets = _.map($scope.datasets, function (ds) {
                if (ds.datasetSpec == dataset.datasetSpec){
                    ds = dataset;
                }
                return ds;
            });
        };

        // The last index verification, as something the row can show and the
        // toolbar can count. Two separate signals, deliberately:
        //
        //   indexShort - fewer records in the index than expected. This is the
        //                one that matters and the one that hid: Hub3 names no
        //                failing records for a silent drop, so indexingErrorCount
        //                is 0 and only the gap between the two counts shows it.
        //   indexWarning - any non-success verification, gap or not.
        function decorateIndexWarning(dataset) {
            var indexed = dataset.indexingRecordsIndexed;
            var expected = dataset.indexingRecordsExpected;
            dataset.indexShort = angular.isNumber(indexed) && angular.isNumber(expected) &&
                expected > 0 && indexed < expected;
            dataset.indexWarning = dataset.indexShort ||
                (!!dataset.indexingLastStatus && dataset.indexingLastStatus !== 'success');
            dataset.indexWarningTitle = dataset.indexWarning
                ? (dataset.indexShort
                    ? (expected - indexed) + ' record(s) missing from the index: ' + indexed +
                      ' of ' + expected + ' expected. ' +
                      (dataset.indexingLastMessage || '') + ' Click for the indexing errors.'
                    : 'Indexing ' + dataset.indexingLastStatus + ': ' +
                      (dataset.indexingLastMessage || 'see indexing errors'))
                : null;
            return dataset.indexWarning;
        }

        $scope.updateDatasetStateCounter = function () {
            var datasetStateCounter = _.countBy($scope.datasets, function (dataset) {
                // Use stateCurrentForFilter if available (includes active state), otherwise stateCurrent
                var state = dataset.stateCurrentForFilter || dataset.stateCurrent;
                return state.name;
            });

            // Count activity-based states separately
            var workingCount = 0;
            var queuedCount = 0;
            var retryCount = 0;
            var indexWarningCount = 0;
            _.forEach($scope.datasets, function(dataset) {
                if (dataset.isProcessing || dataset.isSaving) workingCount++;
                if (dataset.isQueued) queuedCount++;
                if (dataset.inRetry && !dataset.isProcessing && !dataset.isSaving && !dataset.isQueued) retryCount++;
                if (decorateIndexWarning(dataset)) indexWarningCount++;
            });
            $scope.retryDatasetCount = retryCount;
            $scope.indexWarningCount = indexWarningCount;

            $scope.datasetStates = _.map(
                $scope.datasetStates,
                function (state) {
                    if (state.name === 'stateWorking') {
                        state.count = workingCount;
                    } else if (state.name === 'stateQueued') {
                        state.count = queuedCount;
                    } else if (_.has(datasetStateCounter, state.name)) {
                        state.count = datasetStateCounter[state.name];
                    } else {
                        state.count = 0;
                    }
                    return state;
                }
            );
        };

        $scope.createDataset = function () {
            datasetListService.create($scope.newDataset.spec, $scope.newDataset.character.code, $scope.newDataset.character.prefix).then(function () {
                $scope.cancelNewFile();
                $location.search("dataset", $scope.newDataset.spec);
                $scope.newDataset.specTyped = $scope.newDataset.spec = undefined;
                $scope.fetchDatasetList();
            });
        };

        $scope.fastSave = function(dataset, fromState) {
            console.log("fastSave called with dataset:", dataset, "fromState:", fromState);

            if (!dataset || !dataset.datasetSpec) {
                modalAlert.error("Error", "Invalid dataset");
                return;
            }

            // Determine steps based on specified state or current state
            // Note: Fast save uses incremental workflow (Process → Save, skips Analysis)
            var steps = [];
            var state = fromState || null;

            // If no state specified, auto-detect from current state
            if (!state) {
                if (dataset.stateAnalyzed) {
                    state = 'stateAnalyzed';
                } else if (dataset.stateProcessed) {
                    state = 'stateProcessed';
                } else if (dataset.stateProcessable) {
                    state = 'stateProcessable';
                } else if (dataset.stateSourced) {
                    state = 'stateSourced';
                }
            }

            // Map state to workflow steps
            if (state === 'stateAnalyzed') {
                steps = ["Save"];
            } else if (state === 'stateProcessed') {
                steps = ["Save"];
            } else if (state === 'stateProcessable') {
                steps = ["Process", "Save"];
            } else if (state === 'stateSourced') {
                steps = ["Prepare records", "Process", "Save"];
            } else {
                console.log("Dataset not in valid state for fast save");
                modalAlert.error("Error", "Dataset not ready for fast save");
                return;
            }

            var stepsList = steps.join(" → ");
            var confirmMessage = "Run workflow: " + stepsList + "\n\nfor dataset '" + dataset.datasetSpec + "'?";

            console.log("Showing confirm modal");
            modalAlert.confirm("Fast Save Confirmation", confirmMessage, function() {
                console.log("Confirm callback executed");
                // On confirm - execute fast save after server-side readiness checks
                datasetListService.fastSave(dataset.datasetSpec, state)
                    .then(function(reply) {
                        console.log("Fast save queued: " + stepsList, reply);
                    })
                    .catch(function(error) {
                        console.log("Fast save error:", error);
                        modalAlert.error("Fast Save Failed",
                            error.data && error.data.problem ? error.data.problem : error.statusText);
                    });
            });
        };

        // Bulk selection and actions
        $scope.selectAll = false;

        $scope.selectedCount = function() {
            return $scope.datasets.filter(function(ds) { return ds.selected && ds.visible; }).length;
        };

        $scope.toggleSelectAll = function() {
            $scope.datasets.forEach(function(ds) {
                if (ds.visible) ds.selected = $scope.selectAll;
            });
        };

        $scope.clearSelection = function() {
            $scope.selectAll = false;
            $scope.datasets.forEach(function(ds) { ds.selected = false; });
        };

        $scope.bulkFastSave = function() {
            var selected = $scope.datasets.filter(function(ds) { return ds.selected && ds.visible; });
            if (selected.length === 0) return;

            var confirmMessage = "Run Fast Save on " + selected.length + " datasets?";
            modalAlert.confirm("Bulk Fast Save", confirmMessage, function() {
                var delay = 0;
                selected.forEach(function(ds) {
                    // Where does the work actually have to start?
                    //
                    // Not "the furthest state this dataset has ever reached" --
                    // that is what this did, and it answered stateProcessed for
                    // a dataset whose source was harvested today and whose
                    // processed output was a week old. Fast Save then re-sent
                    // the stale output without processing anything, in seconds,
                    // which looks like success and ships last week's records.
                    //
                    // So compare the stamps and start at the first stage whose
                    // input is newer than its output.
                    // The list decorates each state stamp into {d, t, dt};
                    // new Date() of that object is NaN, every comparison
                    // below was false, and no command was sent at all.
                    var ts = function(v) {
                        if (!v) return 0;
                        return Date.parse(typeof v === 'string' ? v : v.dt.join('T')) || 0;
                    };
                    var sourced = ts(ds.stateSourced),
                        processable = ts(ds.stateProcessable),
                        processed = ts(ds.stateProcessed),
                        saved = Math.max(ts(ds.stateSaved), ts(ds.stateIncrementalSaved));

                    var state = null;
                    if (sourced > processed) state = 'stateSourced';
                    else if (processable > processed) state = 'stateProcessable';
                    else if (processed > saved) state = 'stateProcessed';
                    else if (ds.stateAnalyzed) state = 'stateAnalyzed';
                    else if (processed) state = 'stateProcessed';
                    else if (processable) state = 'stateProcessable';
                    else if (sourced) state = 'stateSourced';

                    if (state) {
                        // Stagger commands slightly to avoid overwhelming the queue
                        $timeout(function() {
                            // The second argument is not optional in practice:
                            // without it the server auto-detects by lattice and
                            // picks the furthest-along state, which silently
                            // degrades a requested re-chain into a save-only
                            // run. Its own comment says so.
                            datasetListService.fastSave(ds.datasetSpec, state)
                                .then(function(reply) {
                                    console.log("Bulk fast save queued: " + ds.datasetSpec, reply);
                                })
                                .catch(function(error) {
                                    console.log("Bulk fast save error for " + ds.datasetSpec + ":", error);
                                });
                        }, delay);
                        delay += 200;
                    }
                });
                $scope.clearSelection();
            });
        };

        // ==================== Bulk Set Rec-Def Version ====================

        $scope.bulkRecDef = {
            availablePrefixes: [],
            selectedPrefix: '',
            availableVersions: [],
            selectedHash: '',
            preflight: [],            // [{spec, ok, problem?}]
            force: false,
            regenSip: false,
            fastSave: false,
            running: false
        };

        $scope.openBulkSetRecDef = function() {
            var selected = $scope.datasets.filter(function(ds) { return ds.selected && ds.visible; });
            if (selected.length === 0) {
                modalAlert.error("Set Rec-Def", "Select at least one dataset first.");
                return;
            }
            // Check all selected share a single prefix
            var prefixes = {};
            selected.forEach(function(ds) {
                var p = ds.datasetMapToPrefix || ds.mappingPrefix || '';
                if (p) prefixes[p] = true;
            });
            var prefixList = Object.keys(prefixes);
            if (prefixList.length === 0) {
                modalAlert.error("Set Rec-Def", "Selected datasets have no resolved prefix.");
                return;
            }
            if (prefixList.length > 1) {
                modalAlert.error("Set Rec-Def", "Mixed prefixes selected: " + prefixList.join(", ") +
                    ". Pick datasets that share one prefix.");
                return;
            }
            $scope.bulkRecDef.selectedPrefix = prefixList[0];
            $scope.bulkRecDef.preflight = [];
            $scope.bulkRecDef.selectedHash = '';
            $scope.bulkRecDef.force = false;
            $scope.bulkRecDef.regenSip = false;
            $scope.bulkRecDef.fastSave = false;
            $http.get('/narthex/app/rec-defs/' + $scope.bulkRecDef.selectedPrefix).then(function(response) {
                $scope.bulkRecDef.availableVersions = response.data.versions || [];
                $scope.showBulkRecDefModal = true;
            });
        };

        $scope.closeBulkRecDef = function() {
            $scope.showBulkRecDefModal = false;
        };

        $scope.runBulkRecDefPreflight = function() {
            var selected = $scope.datasets.filter(function(ds) { return ds.selected && ds.visible; });
            if (!$scope.bulkRecDef.selectedHash) return;
            var specs = selected.map(function(ds) { return ds.datasetSpec; });
            $http.get('/narthex/app/datasets/rec-def-preflight', {
                params: {
                    prefix: $scope.bulkRecDef.selectedPrefix,
                    hash: $scope.bulkRecDef.selectedHash,
                    datasets: specs.join(',')
                }
            }).then(function(response) {
                $scope.bulkRecDef.preflight = response.data.results || [];
            });
        };

        $scope.applyBulkRecDef = function() {
            var selected = $scope.datasets.filter(function(ds) { return ds.selected && ds.visible; });
            var specs = selected.map(function(ds) { return ds.datasetSpec; });
            $scope.bulkRecDef.running = true;
            $http.post('/narthex/app/datasets/bulk-set-rec-def', {
                datasets: specs,
                prefix: $scope.bulkRecDef.selectedPrefix,
                hash: $scope.bulkRecDef.selectedHash,
                force: $scope.bulkRecDef.force,
                regenSip: $scope.bulkRecDef.regenSip,
                fastSave: $scope.bulkRecDef.fastSave
            }).then(function(response) {
                $scope.bulkRecDef.running = false;
                var results = response.data.results || [];
                var ok = results.filter(function(r) { return r.ok; }).length;
                var failed = results.length - ok;
                modalAlert.info("Bulk Set Rec-Def Complete",
                    "Switched: " + ok + " / " + results.length + ". Failed: " + failed +
                    (failed > 0 ? "\n\nDetails: " + JSON.stringify(results.filter(function(r) { return !r.ok; })) : ""));
                $scope.showBulkRecDefModal = false;
                $scope.clearSelection();
            }, function(error) {
                $scope.bulkRecDef.running = false;
                modalAlert.error("Bulk Set Rec-Def Failed",
                    (error.data && error.data.problem) || error.statusText);
            });
        };

        $scope.openAllDatasets = false;
        $scope.$watch('openAllDatasets', function(newValue, oldValue, scope){
            var listRowHeaders = angular.element(document.getElementsByClassName("clickable"));
            var listRowItems = angular.element(document.getElementsByClassName("dataset-metadata"));
            if($scope.openAllDatasets == true) {
                listRowHeaders.removeClass('closed');
                listRowHeaders.addClass('open');
                listRowItems.removeClass('closed');
                listRowItems.addClass('expanded');
            } else {
                listRowHeaders.addClass('closed');
                listRowHeaders.removeClass('open');
                listRowItems.addClass('closed');
                listRowItems.removeClass('expanded');
            }
        });
    };

    DatasetListCtrl.$inject = [
        "$rootScope", "$scope", "datasetListService", "$location", "pageScroll", "modalAlert", "$timeout", "$routeParams"
    ];

    // these lists must match with DsInfo.scala

    var metadataFields = [
        "datasetName", "datasetDescription", "datasetAggregator", "datasetOwner", "datasetLanguage", "datasetRights", "datasetType", "datasetTags", "edmType", "datasetDataProviderURL", "datasetIsShownAtTemplate"
    ];

    var harvestFields = [
        "harvestType", "harvestURL", "harvestDataset", "harvestPrefix", "harvestSearch", "harvestRecord", "harvestDownloadURL",
        "harvestContinueOnError", "harvestErrorThreshold", "harvestUsername", "harvestPassword",
        // JSON harvest fields
        "harvestJsonItemsPath", "harvestJsonIdPath", "harvestJsonTotalPath",
        "harvestJsonPageParam", "harvestJsonPageSizeParam", "harvestJsonPageSize",
        "harvestJsonDetailPath", "harvestJsonSkipDetail", "harvestJsonXmlRoot", "harvestJsonXmlRecord",
        "harvestApiKeyParam", "harvestApiKey"
    ];

    var harvestCronFields = [
        "harvestPreviousTime", "harvestDelay", "harvestDelayUnit", "harvestIncremental",
        "harvestDateOnly"
    ];

    var idFilterFields = [
        "idFilterType", "idFilterExpression"
    ];

    var publishFields = [
        "publishOAIPMH", "publishIndex", "publishLOD"
    ];

    var categoriesFields = [
        "categoriesInclude"
    ];

    var harvestingStatisticsFields = [
        "lastFullHarvestTime", "processedValid", "processedInvalid",
        "lastIncrementalHarvestTime", "processedIncrementalValid", "processedIncrementalInvalid"
    ];

    var DatasetEntryCtrl = function ($rootScope, $scope, datasetListService, $location, $timeout, $upload, $routeParams, modalAlert, $http, $modal) {
        if (!$scope.dataset) {
            modalAlert.error("Dataset Error", "No dataset specified!");
            return;
        }

        // Pass enableDefaultMappings to scope for conditional display
        $scope.enableDefaultMappings = $rootScope.enableDefaultMappings;

        // Function for tab switching (needed for mapping tab)
        // Initialize activity modal state
        $scope.activityModal = { visible: false };
        $scope.subscribe($scope.dataset.datasetSpec, function (message) {
            function addProgressMessage(p) {
                var pre = progressStates[p.state] + " " + p.count.toString();
                var post = '';
                switch (p.type) {
                    case "progress-percent":
                        post = " %";
                        break;
                    case "progress-workers":
                        p.count = 100;
                        post = " worker(s)";
                        break;
                    case "progress-pages":
                        p.count = p.count % 100;
                        post = " page(s)";
                        break;
                }
                p.message = pre + post;
                if (p.count < 10) p.count = 10; // minimum space to write the text above
                return p;
            }

            $scope.datasetBusy = false;
            $scope.dataset.commandPending = null;

            safeApply($scope, function () {
                if (message.progressState) {
                    $scope.dataset.progress = addProgressMessage({
                        state: message.progressState,
                        type: message.progressType,
                        count: parseInt(message.count),
                        currentPage: message.currentPage,
                        totalPages: message.totalPages,
                        currentRecords: message.currentRecords,
                        totalRecords: message.totalRecords,
                        errorRecoveryUrl: message.errorRecoveryUrl,
                        errorPagesTotal: message.errorPagesTotal,
                        errorPagesRecovered: message.errorPagesRecovered
                    });
                    $scope.datasetBusy = true;
                }
                else {
                    // Preserve progress and previous operation from current dataset when receiving state updates
                    var existingProgress = $scope.dataset.progress;
                    var previousStateRaw = $scope.dataset.stateRaw;
                    var previousStateSourced = $scope.dataset.stateSourced;
                    var previousHarvestInRetry = $scope.dataset.harvestInRetry;

                    // Merge message into existing dataset (like collapsed handler does)
                    // This preserves existing state fields that aren't in the message
                    angular.extend($scope.dataset, message);
                    // Clear error fields when absent from message (extend won't remove old keys)
                    if (!message.datasetErrorMessage) $scope.dataset.datasetErrorMessage = null;
                    if (!message.datasetErrorTime) $scope.dataset.datasetErrorTime = null;
                    if (!message.errorMessage) $scope.dataset.errorMessage = null;
                    // Same for operation tracking: the server removes these on
                    // return to Idle, but extend kept the stale value — which
                    // made the progress-restore below hold the bar at 100% forever.
                    if (!message.currentOperation) $scope.dataset.currentOperation = null;
                    if (!message.operationStatus) $scope.dataset.operationStatus = null;
                    clearAbsentStates($scope.dataset, message);
                    $scope.decorateDataset($scope.dataset);

                    // Restore progress if dataset is still active (has current operation)
                    if (existingProgress && $scope.dataset.currentOperation) {
                        $scope.dataset.progress = existingProgress;
                    } else {
                        // Clear progress when operation completes (no currentOperation)
                        delete $scope.dataset.progress;
                    }
                    // Use the merged/decorated dataset, not raw message
                    $scope.updateDatasetList($scope.dataset);
                    $scope.updateDatasetStateCounter();
                    $scope.datasetBusy = false;

                    // Check for zero-record harvest completion
                    // Detection: stateRaw just changed from null to a value, with no acquiredRecordCount
                    var stateRawJustSet = !previousStateRaw && $scope.dataset.stateRaw;
                    var noRecordsAcquired = !$scope.dataset.acquiredRecordCount || $scope.dataset.acquiredRecordCount === 0;
                    var notSourced = !$scope.dataset.stateSourced;

                    if (stateRawJustSet && noRecordsAcquired && notSourced) {
                        modalAlert.confirm(
                            "Sample Harvest: 0 Records",
                            "The endpoint returned 0 records. This may indicate:\n\n" +
                            "• Incorrect harvest URL\n" +
                            "• Empty source\n" +
                            "• Authentication required\n\n" +
                            "Do you want to reset the record counts to 0?",
                            function() {
                                // User clicked "Yes" - reset counts via API call
                                datasetListService.command($scope.dataset.datasetSpec, "reset counts");
                            }
                        );
                    }

                    // Check for harvest error (entered retry mode)
                    var justEnteredRetry = !previousHarvestInRetry && $scope.dataset.harvestInRetry;
                    if (justEnteredRetry && $scope.dataset.harvestRetryMessage) {
                        modalAlert.alert(
                            "Harvest Error",
                            "The harvest failed with error:\n\n" + $scope.dataset.harvestRetryMessage +
                            "\n\nThe system will automatically retry. You can also check the harvest configuration."
                        );
                    }
                }
            });
        });

        $scope.$on('$destroy', function () {
            $scope.unsubscribe($scope.dataset.spec);
        });
        $scope.leftTabOpen = "metadata";
        $scope.rightTabOpen = $scope.dataset.harvestURL ? "harvest" : "drop";
        $scope.expanded = $routeParams.dataset == $scope.dataset.datasetSpec;
        // If auto-expanded from URL, fetch full dataset data
        if ($scope.expanded) {
            $scope.expandDataset($scope.dataset);
        }
        $scope.idFilter = {};
        var baseUrl = angular.element("#content-wrapper").data("nave-url");
        // Hub3 v2 search API filtered to this dataset (post-Fuseki: the old
        $scope.sparqlPath = baseUrl + "/api/search/v2?rows=10&qf=meta.spec:" + $scope.dataset.datasetSpec;
        $scope.searchLink = baseUrl + "/api/search/v2?rows=10&qf=meta.spec:" + $scope.dataset.datasetSpec;

        $scope.apiLink = baseUrl + "/api/search/v1/?q=delving_spec:" + $scope.dataset.datasetSpec;
        // todo: note that edm is hardcoded here:
        $scope.oaiPmhLink = baseUrl + "/api/oai-pmh?verb=ListRecords&metadataPrefix=edm&set=" + $scope.dataset.datasetSpec;
        $scope.apiPathErrors = $scope.apiPrefix + $scope.dataset.datasetSpec + "/errors";
        $scope.apiPathBulkActions = $scope.apiPrefix + $scope.dataset.datasetSpec + "/bulkactions";
        $scope.apiPathNquads = $scope.apiPrefix + $scope.dataset.datasetSpec + "/nquads";
        $scope.apiPathSourced = $scope.apiPrefix + $scope.dataset.datasetSpec + "/sourced";
        $scope.apiPathProcessed = $scope.apiPrefix + $scope.dataset.datasetSpec + "/processed";
        $scope.apiPathHarvestLog = $scope.apiPrefix + $scope.dataset.datasetSpec + "/log";
        $scope.apiDownloadSipZip = "/narthex/sip-app/" + $scope.dataset.datasetSpec;
        $scope.apiWebResourcePath = "/data/webresource/" + $scope.dataset.orgId + "/" + $scope.dataset.datasetSpec + "/source/";


        // Build preview URLs for harvest testing
        // URLs are encoded so that ? and & in the target URL become part of the path
        // rather than being interpreted as query parameters for the Narthex preview route
        function buildPreviewUrls() {
            if($scope.dataset.harvestURL && $scope.dataset.harvestType == 'pmh') {
                var pmhUrl;
                if ($scope.dataset.harvestRecord) {
                    pmhUrl = $scope.dataset.harvestURL.replace('?', '') + "?verb=GetRecord&metadataPrefix=" + $scope.dataset.harvestPrefix;
                    pmhUrl = pmhUrl + "&identifier=" + $scope.dataset.harvestRecord;
                } else if ($scope.dataset.harvestDataset) {
                    pmhUrl = $scope.dataset.harvestURL.replace('?', '') + "?verb=ListRecords&metadataPrefix=" + $scope.dataset.harvestPrefix;
                    pmhUrl = pmhUrl + "&set=" + $scope.dataset.harvestDataset;
                } else {
                    pmhUrl = $scope.dataset.harvestURL.replace('?', '') + "?verb=ListRecords&metadataPrefix=" + $scope.dataset.harvestPrefix;
                }
                // Store both raw and encoded versions
                $scope.pmhPreviewBase = pmhUrl;
                $scope.pmhPreviewEncoded = encodeURIComponent(pmhUrl);
            }
            if ($scope.dataset.harvestType == 'adlib' && $scope.dataset.harvestURL) {
                var adlibUrl = $scope.dataset.harvestURL.replace('?', '');
                if ($scope.dataset.harvestDataset) {
                    adlibUrl = adlibUrl + "?database=" + $scope.dataset.harvestDataset;
                }
                var connector = $scope.dataset.harvestDataset ? "&" : "?";
                var searchValue = $scope.dataset.harvestSearch ? $scope.dataset.harvestSearch : "all";
                adlibUrl = adlibUrl + connector + "search=" + searchValue;
                // Store both raw and encoded versions
                $scope.adlibPreviewBase = adlibUrl;
                $scope.adlibPreviewEncoded = encodeURIComponent(adlibUrl);
            }
        }

        // Mirrors Scala-side Harvesting.formatFromParameter so preview matches actual harvest:
        // dateOnly=true → YYYY-MM-DD (no Z), else YYYY-MM-DDTHH:MM:SSZ
        function formatIncrementalFromParam() {
            var trimmed = $scope.trimMillis($scope.dataset.edit.harvestPreviousTime);
            if (!trimmed) return '';
            if ($scope.dataset.edit.harvestDateOnly === 'true') {
                var tIdx = trimmed.indexOf('T');
                return tIdx > 0 ? trimmed.substring(0, tIdx) : trimmed;
            }
            return trimmed + 'Z';
        }

        // Build encoded preview URL with optional 'from' parameter for incremental harvest
        $scope.getIncrementalPreviewUrl = function() {
            if (!$scope.pmhPreviewBase) return '';
            var fromParam = formatIncrementalFromParam();
            if (!fromParam) return '/narthex/preview/' + encodeURIComponent($scope.pmhPreviewBase);
            var fullUrl = $scope.pmhPreviewBase + '&from=' + fromParam;
            return '/narthex/preview/' + encodeURIComponent(fullUrl);
        };

        // Copy harvest URL to clipboard with visual feedback
        $scope.harvestUrlCopied = false;
        $scope.incrementalUrlCopied = false;
        $scope.copyHarvestUrl = function(url, isIncremental) {
            if (!url) return;
            var flagName = isIncremental ? 'incrementalUrlCopied' : 'harvestUrlCopied';
            if (navigator.clipboard) {
                navigator.clipboard.writeText(url);
            } else {
                var textarea = document.createElement('textarea');
                textarea.value = url;
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                document.body.removeChild(textarea);
            }
            $scope[flagName] = true;
            $timeout(function() { $scope[flagName] = false; }, 2000);
        };

        // Get the raw harvest URL for the current harvest type
        $scope.getRawHarvestUrl = function() {
            var type = $scope.dataset.edit.harvestType;
            if (type == 'pmh') return $scope.pmhPreviewBase;
            if (type == 'adlib') return $scope.adlibPreviewBase;
            if (type == 'download') return $scope.dataset.edit.harvestDownloadURL;
            if (type == 'json') return '/narthex/preview/json/' + $scope.dataset.datasetSpec;
            return '';
        };

        // Get the raw incremental harvest URL
        $scope.getRawIncrementalUrl = function() {
            if (!$scope.pmhPreviewBase) return '';
            var fromParam = formatIncrementalFromParam();
            if (!fromParam) return $scope.pmhPreviewBase;
            return $scope.pmhPreviewBase + '&from=' + fromParam;
        };

        // Build preview URLs initially
        buildPreviewUrls();

        // Watch for harvestURL changes (when full data is loaded after lightweight initial load)
        $scope.$watch('dataset.harvestURL', function(newVal, oldVal) {
            if (newVal && newVal !== oldVal) {
                buildPreviewUrls();
            }
        });
        function setUnchanged() {
            // Safety check: ensure dataset.edit exists before comparing
            if (!$scope.dataset || !$scope.dataset.edit) {
                return;
            }

            function unchanged(fieldNameList) {
                var unchanged = true;
                _.forEach(fieldNameList, function (fieldName) {
                    if (!angular.equals($scope.dataset[fieldName], $scope.dataset.edit[fieldName])) {
//                    console.log("changed " + fieldName);
                        unchanged = false;
                    }
                });
                return unchanged;
            }

            $scope.unchangedMetadata = unchanged(metadataFields);
            $scope.unchangedPublish = unchanged(publishFields);
            $scope.unchangedHarvest = unchanged(harvestFields);
            $scope.unchangedHarvestCron = unchanged(harvestCronFields);
            $scope.unchangedIdFilter = unchanged(idFilterFields);
            $scope.unchangedCategories = unchanged(categoriesFields);
            $scope.incrementalPreview  = $scope.dataset['harvestPreviousTime'];
        }

        $scope.$watch("dataset.edit", setUnchanged, true); // deep comparison

        $scope.$watch("dataset", function (newDs) {
            //console.log("watched ds="+$scope.dataset.datasetSpec);
            setUnchanged()
        });

        $scope.$watch("expanded", function (expanded) {
            if (expanded) {
                $location.search("dataset", $scope.dataset.datasetSpec);
            }
        });

        $scope.receiveDropped = function ($files) {
            //$files: an array of files selected, each file has name, size, and type.  Take the first only.
            if (!($files.length && !$scope.dataset.uploading)) return;
            var onlyFile = $files[0];
            if (!(onlyFile.name.endsWith('.xml.gz') || onlyFile.name.endsWith('.xml') || onlyFile.name.endsWith('.csv') || onlyFile.name.endsWith('.sip.zip'))) {
                modalAlert.warning("Invalid File Type", "Sorry, the file must end with '.xml.gz', '.xml', '.csv' or '.sip.zip'");
                return;
            }
            $scope.dataset.uploading = true;
            $upload.upload({
                url: '/narthex/app/dataset/' + $scope.dataset.datasetSpec + '/upload',
                file: onlyFile
            }).progress(
                function (evt) {
                    if ($scope.dataset.uploading) $scope.dataset.uploadPercent = parseInt(100.0 * evt.loaded / evt.total);
                }
            ).success(
                function () {
                    $scope.dataset.uploading = false;
                    $scope.dataset.uploadPercent = null;
                }
            ).error(
                function (data, status, headers, config) {
                    $scope.dataset.uploading = false;
                    $scope.dataset.uploadPercent = null;
                    console.log("Failure during upload: data", data);
                    console.log("Failure during upload: status", status);
                    console.log("Failure during upload: headers", headers);
                    console.log("Failure during upload: config", config);
                    modalAlert.error("Upload Failed", data.problem || "An error occurred during upload");
                }
            );
        };

        $scope.showMetadataSubmitSuccess = false;

        function setProperties(propertyList) {
            var payload = {propertyList: propertyList, values: {}};
            _.forEach(propertyList, function (propertyName) {
                var value = angular.copy($scope.dataset.edit[propertyName]);
                // Backend expects all values as strings - convert numbers to strings
                if (typeof value === 'number') {
                    value = value.toString();
                }
                payload.values[propertyName] = value;
                //console.log(propertyName, value);
            });
            datasetListService.setDatasetProperties($scope.dataset.datasetSpec, payload);
            $scope.showMetadataSubmitSuccess = true;
        }

        $scope.submitMetadataForm = function (metadataform) {
            if (metadataform.$valid) {
                setProperties(metadataFields);
            }
        }

        $scope.setMetadata = function () {
            setProperties(metadataFields);
        };

        $scope.setPublish = function () {
            setProperties(publishFields);
        };

        $scope.setCategories = function () {
            setProperties(categoriesFields)
        };

        $scope.setHarvest = function () {
            // Filter out harvestPassword and harvestApiKey if empty and already set
            // This prevents overwriting existing credentials with empty values
            var fieldsToSave = _.filter(harvestFields, function(field) {
                if (field === 'harvestPassword') {
                    var passwordValue = $scope.dataset.edit.harvestPassword;
                    var passwordIsEmpty = !passwordValue || passwordValue === '';
                    var passwordAlreadySet = $scope.dataset.harvestPasswordSet;
                    // Don't include password field if empty AND password already exists
                    if (passwordIsEmpty && passwordAlreadySet) {
                        return false;
                    }
                }
                if (field === 'harvestApiKey') {
                    var apiKeyValue = $scope.dataset.edit.harvestApiKey;
                    var apiKeyIsEmpty = !apiKeyValue || apiKeyValue === '';
                    var apiKeyAlreadySet = $scope.dataset.harvestApiKeySet;
                    // Don't include API key field if empty AND API key already exists
                    if (apiKeyIsEmpty && apiKeyAlreadySet) {
                        return false;
                    }
                }
                return true;
            });
            setProperties(fieldsToSave);
        };

        $scope.setHarvestCron = function () {
            setProperties(harvestCronFields);
        };

        $scope.trimMillis = function (time) {
            if (!time) {
                return time
            }
            var replacement = time.replace(/\.[0-9]+/, '')
            console.log(time, replacement)
            return replacement
        };

        $scope.setIdFilter = function () {
            setProperties(idFilterFields);
        };

        $scope.isLater = function (currState, nextState) {
            if (!nextState) return true;
            if (currState) return currState.dt > nextState.dt;
            return false;
        };

        $scope.isCurrent = function (currState) {
            return currState == $scope.dataset.stateCurrent.name;
        };

        $scope.showLastSourcedPage = function () {
            window.open($scope.apiPathSourced, "_blank")
        };

        $scope.showLastProcessedPage = function () {
            window.open($scope.apiPathProcessed, "_blank")
        };

        $scope.resetDatasetState = function () {
            console.log("Resetting the dataset state.");
            command("resetToDormant", "reset state?");
        };

        $scope.showInvalidRecordsPage = function () {
            window.open($scope.apiPathErrors, "_blank")
        };


        $scope.showsBulkActionsPage = function () {
            window.open($scope.apiPathBulkActions, "_blank")
        };

        $scope.showsNquadsPage = function () {
            window.open($scope.apiPath, "_blank")
        };

        $scope.showHarvestingLog = function () {
            window.open($scope.apiPathHarvestLog, "_blank")
        };

        $scope.goToDataset = function () {
            // If raw analyzed but delimiters not valid, go to delimiter setting page
            if ($scope.dataset.stateRawAnalyzed && !$scope.dataset.delimitersValid) {
                $location.path("/dataset-delimiter/" + $scope.dataset.datasetSpec);
            } else {
                $location.path("/dataset/" + $scope.dataset.datasetSpec);
            }
        };

        $scope.goToSparql = function () {
            window.open($scope.sparqlPath, "_blank")
        };


        function command(command, areYouSure, after) {
            function executeCommand() {
                datasetListService.command($scope.dataset.datasetSpec, command).then(function (reply) {
                    console.log("command: " + command + " has reply: " + reply + " (" + $scope.dataset.datasetSpec + ")");
                    // Trigger a refresh command to update the dataset state in UI
                    return datasetListService.command($scope.dataset.datasetSpec, "refresh");
                }).then(function () {
                    if (after) after();
                });
            }

            if (areYouSure) {
                modalAlert.confirm("Confirm Action", areYouSure, executeCommand);
            } else {
                executeCommand();
            }
        }

        $scope.interruptProcessing = function () {
            command("interrupt", "Interrupt processing?");
        };

        $scope.clearError = function () {
            command("clear error", null);
        };

        $scope.retryNow = function () {
            // Immediately update UI to show retry is starting
            $scope.dataset.inRetry = false;
            $scope.dataset.commandPending = "Retrying...";
            command("retry now", null);
        };

        $scope.stopRetrying = function () {
            command("stop retrying", "Stop automatic retry and show error?");
        };

        $scope.deleteDataset = function () {
            command("delete", "Delete dataset?", function () {
                $timeout($scope.fetchDatasetList, 2000);
            });
        };

        $scope.start = function (commandMessage, question) {
            $scope.datasetBusy = true;
            $scope.dataset.commandPending = "Starting...";
            command(commandMessage, question);
        };

        // Force resend (#3548): every record goes to the index again, even
        // when its content is unchanged (a normal save skips those).
        $scope.resendAll = function (dataset) {
            if (!confirm('Resend ALL records of ' + dataset.datasetSpec +
                    ' to the index? Use this when index representation changed while the data did not.')) {
                return;
            }
            $scope.datasetBusy = true;
            $scope.dataset.commandPending = "Starting...";
            $http.post('/narthex/app/dataset/' + dataset.datasetSpec + '/resend').then(function (response) {
                // save is queued server-side; websocket updates take it from here
            }, function () {
                $scope.datasetBusy = false;
                alert('Resend failed to start');
            });
        };

        $scope.remove = function (commandMessage, question) {
            command(commandMessage, question);
        };

        /**
         * View the source analysis tree in a new window.
         * Opens the source-index JSON endpoint for the dataset.
         */
        $scope.viewSourceAnalysis = function (dataset) {
            var spec = dataset ? dataset.datasetSpec : $scope.dataset.datasetSpec;
            $location.path('/dataset/' + spec).search({type: 'source'});
        };

        function fetchSipFileList() {
            datasetListService.listSipFiles($scope.dataset.datasetSpec).then(function (data) {
                $scope.sipFiles = (data && data.list && data.list.length) ? data.list : undefined;
            });
        }

        // fetchSipFileList();

        $scope.deleteSipZip = function () {
            datasetListService.deleteLatestSipFile($scope.dataset.datasetSpec).then(function () {
                fetchSipFileList();
            });
        };

        $scope.openActivityModal = function () {
            console.log('Opening activity modal for dataset:', $scope.dataset.datasetSpec);

            // Create child scope for the modal
            var modalScope = $scope.$new();
            modalScope.spec = $scope.dataset.datasetSpec;
            modalScope.loading = true;
            modalScope.activities = [];
            modalScope.error = null;

            // Helper functions for the template
            modalScope.formatTimestamp = function(timestamp) {
                if (!timestamp) return '-';
                var date = new Date(timestamp);
                return date.toLocaleString();
            };

            modalScope.formatDuration = function(seconds) {
                if (seconds === null || seconds === undefined) return '-';
                if (seconds < 60) return seconds.toFixed(1) + 's';
                var minutes = Math.floor(seconds / 60);
                var secs = Math.floor(seconds % 60);
                return minutes + 'm ' + secs + 's';
            };

            modalScope.getStatusClass = function(status) {
                if (!status) return 'label-default';
                switch(status.toLowerCase()) {
                    case 'success': return 'label-success';
                    case 'completed': return 'label-success';
                    case 'failed': return 'label-danger';
                    case 'error': return 'label-danger';
                    case 'in progress': return 'label-info';
                    case 'running': return 'label-info';
                    default: return 'label-default';
                }
            };

            modalScope.getOperationLabel = function(activity) {
                return activity.operation || 'Workflow';
            };

            modalScope.getTriggerLabel = function(activity) {
                if (activity.trigger === 'manual') return 'Manual';
                if (activity.trigger === 'scheduled') return 'Scheduled';
                if (activity.trigger === 'cron') return 'Cron';
                return activity.trigger || '-';
            };

            modalScope.toggleWorkflow = function(activity) {
                activity.expanded = !activity.expanded;
            };

            modalScope.close = function() {
                modalScope.$destroy();
                $scope.activityModal.visible = false;
            };

            // Show the modal
            $scope.activityModal = { visible: true, scope: modalScope };
            console.log('Modal visibility set to:', $scope.activityModal.visible);

            // Fetch activity log
            var activityUrl = $scope.apiPrefix + $scope.dataset.datasetSpec + "/activity";
            console.log('Fetching activity log from:', activityUrl);
            $http.get(activityUrl, { transformResponse: function(data) { return data; } }).then(
                function(response) {
                    console.log('Activity log received, parsing JSONL...');
                    modalScope.loading = false;
                    // Parse JSONL (JSON Lines format)
                    var lines = response.data.trim().split('\n');
                    var activities = lines.map(function(line) {
                        try {
                            var activity = JSON.parse(line);
                            // Mark workflows for special rendering
                            if (activity.steps && activity.steps.length > 0) {
                                activity.isWorkflow = true;
                                activity.expanded = false;
                            }
                            return activity;
                        } catch(e) {
                            return null;
                        }
                    }).filter(function(item) { return item !== null; });

                    // Reverse to show newest first
                    modalScope.activities = activities.reverse();
                },
                function(error) {
                    modalScope.loading = false;
                    modalScope.error = "Failed to load activity log: " + (error.statusText || "Unknown error");
                }
            );
        };

        function executeIdFilter() {
            // Safety check: ensure dataset.edit exists before accessing properties
            if (!$scope.dataset || !$scope.dataset.edit) {
                return;
            }

            var expression = $scope.dataset.edit.idFilterExpression || '';
            var delimiter = ":::";
            var divider = expression.indexOf(delimiter);
            if (divider < 0) {
                $scope.idFilter.input = "";
                $scope.idFilter.error = "No divider";
                $scope.idFilter.output = "";
            }
            else {
                $scope.idFilter.error = "";
                var regExp = new RegExp(expression.substring(0, divider), 'g');
                var replacement = expression.substring(divider + delimiter.length);
                if($scope.idFilter.input){
                    $scope.idFilter.output = $scope.idFilter.input.replace(regExp, replacement);
                }
            }
        }

        $scope.$watch("idFilter.input", executeIdFilter);
        $scope.$watch("dataset.edit.idFilterExpression", executeIdFilter);

        // ==================== Mapping Source Functions ====================

        // Initialize mapping source state using an object to avoid ng-switch scope issues
        // Note: Use normalized property names (mappingSource, defaultMappingPrefix, etc.)
        // which are set in decorateDataset from various JSON-LD formats
        $scope.mapping = {
            source: $scope.dataset.mappingSource || 'manual',
            defaultPrefix: $scope.dataset.defaultMappingPrefix || '',
            defaultName: $scope.dataset.defaultMappingName || '',
            defaultVersion: $scope.dataset.defaultMappingVersion || 'latest',
            selectedDefault: '',  // Combined "prefix/name" value for dropdown
            useSpecificVersion: false,
            defaultMappings: [],        // List of all mappings for dropdown
            defaultVersions: [],        // Versions for selected mapping
            datasetVersions: []         // Dataset's own mapping versions
        };
        $scope.datasetSchemaPrefix = $scope.dataset.datasetMapToPrefix || '';
        $scope.recDef = {
            current: $scope.dataset.recDefVersionHash || '',
            selected: $scope.dataset.recDefVersionHash || '',
            versions: [],
            prefixCurrent: ''
        };
        $scope.prefixSwitch = {
            availablePrefixes: [],
            selectedPrefix: '',
            availableVersions: [],
            selectedHash: ''
        };

        // Initialize selected mapping from saved state
        if ($scope.mapping.defaultPrefix && $scope.mapping.defaultName) {
            $scope.mapping.selectedDefault = $scope.mapping.defaultPrefix + '/' + $scope.mapping.defaultName;
            if ($scope.mapping.defaultVersion && $scope.mapping.defaultVersion !== 'latest') {
                $scope.mapping.useSpecificVersion = true;
            }
        }

        // Re-initialize mapping state when full dataset data is loaded
        $scope.$watch('dataset.fullDataLoaded', function(newVal, oldVal) {
            if (newVal && !oldVal) {
                // Full data just loaded - update mapping state from normalized dataset properties
                $scope.mapping.source = $scope.dataset.mappingSource || 'manual';
                $scope.mapping.defaultPrefix = $scope.dataset.defaultMappingPrefix || '';
                $scope.mapping.defaultName = $scope.dataset.defaultMappingName || '';
                $scope.mapping.defaultVersion = $scope.dataset.defaultMappingVersion || 'latest';
                $scope.datasetSchemaPrefix = $scope.dataset.datasetMapToPrefix || '';

                if ($scope.mapping.defaultVersion && $scope.mapping.defaultVersion !== 'latest') {
                    $scope.mapping.useSpecificVersion = true;
                }

                // Reload default mappings list, then set the selection after options are loaded
                loadDefaultMappings().then(function() {
                    // Set selectedDefault after dropdown options are available
                    if ($scope.mapping.defaultPrefix && $scope.mapping.defaultName) {
                        $scope.mapping.selectedDefault = $scope.mapping.defaultPrefix + '/' + $scope.mapping.defaultName;
                        // Also load versions for the selected mapping
                        $scope.loadDefaultMappingVersions();
                    }
                });

                // Also load the dataset's own mapping versions (from SIP uploads)
                loadDatasetMappingVersions();
                // Load rec-def versions for this dataset's prefix
                loadRecDefVersions();
                $scope.loadAvailablePrefixes();
            }
        });

        // Load rec-def versions for the dataset's prefix
        function loadRecDefVersions() {
            var prefix = $scope.datasetSchemaPrefix;
            if (!prefix) return;
            $http.get('/narthex/app/rec-defs/' + prefix).then(function(response) {
                $scope.recDef.versions = response.data.versions || [];
                $scope.recDef.prefixCurrent = response.data.currentVersion || '';
                // If dataset has no pin, "selected" reflects effective = prefix current
                if (!$scope.recDef.current) {
                    $scope.recDef.selected = '';  // empty = follow prefix current
                }
            });
        }

        $scope.recDefEffectiveHash = function() {
            return $scope.recDef.current || $scope.recDef.prefixCurrent;
        };

        $scope.applyRecDefVersion = function(force) {
            var hash = $scope.recDef.selected;
            if (!hash) {
                modalAlert.error("Rec-Def Version", "Pick a version first.");
                return;
            }
            var spec = $scope.dataset.datasetSpec;
            $http.post('/narthex/app/dataset/' + spec + '/rec-def-version', {hash: hash, force: !!force}).then(function(response) {
                $scope.recDef.current = hash;
                modalAlert.info("Rec-Def Switched",
                    "Pinned to " + hash + (response.data.forced ? " (forced)" : "") +
                    ". New mapping version: " + response.data.newMappingHash +
                    ". Run 'Generate SIP' + reprocess to apply.");
                loadDatasetMappingVersions();
            }, function(error) {
                if (error.status === 422 && error.data && error.data.problem) {
                    modalAlert.confirm("Mapping incompatible",
                        error.data.problem + "\n\nDetail: " + (error.data.detail || "?") +
                        "\n\nForce-apply anyway? Mapping may need manual fixes before SIP regeneration.",
                        function() { $scope.applyRecDefVersion(true); });
                } else {
                    modalAlert.error("Error", "Failed to switch rec-def version: " +
                        ((error.data && error.data.problem) || error.statusText));
                }
            });
        };

        $scope.clearRecDefPin = function() {
            var spec = $scope.dataset.datasetSpec;
            // Send empty hash → server side: cannot — there is no "unset" endpoint yet.
            // Workaround: setRecDefVersionHash via DsInfo property — implement as a separate clear route in phase 2b if needed.
            modalAlert.info("Not yet supported",
                "Clearing the per-dataset rec-def pin (returning to 'follow prefix current') is not yet exposed. " +
                "For now, set the version explicitly to whichever you want.");
        };

        // ==================== Switch Prefix (cross-prefix) ====================
        $scope.loadAvailablePrefixes = function() {
            $http.get('/narthex/app/rec-defs').then(function(response) {
                $scope.prefixSwitch.availablePrefixes = (response.data || []).map(function(s) { return s.prefix; });
            });
        };

        $scope.onPrefixSwitchChange = function() {
            $scope.prefixSwitch.availableVersions = [];
            $scope.prefixSwitch.selectedHash = '';
            if (!$scope.prefixSwitch.selectedPrefix) return;
            $http.get('/narthex/app/rec-defs/' + $scope.prefixSwitch.selectedPrefix).then(function(response) {
                $scope.prefixSwitch.availableVersions = response.data.versions || [];
            });
        };

        $scope.applyPrefixSwitch = function() {
            var spec = $scope.dataset.datasetSpec;
            var newPrefix = $scope.prefixSwitch.selectedPrefix;
            if (!newPrefix) return;
            if (newPrefix === $scope.datasetSchemaPrefix) {
                modalAlert.error("Switch Prefix", "Already on prefix '" + newPrefix + "'. Use the version dropdown instead.");
                return;
            }
            modalAlert.confirm("Switch Prefix",
                "This will change the dataset prefix from " + ($scope.datasetSchemaPrefix || '?').toUpperCase() +
                " to " + newPrefix.toUpperCase() +
                " and CLEAR the current mapping. You will need to upload a new mapping or pick a default for the new prefix before regenerating SIP.\n\nProceed?",
                function() {
                    $http.post('/narthex/app/dataset/' + spec + '/switch-prefix', {
                        prefix: newPrefix,
                        hash: $scope.prefixSwitch.selectedHash || null
                    }).then(function(response) {
                        modalAlert.info("Prefix Switched",
                            "Now on " + response.data.newPrefix.toUpperCase() +
                            (response.data.newRecDefHash ? " (rec-def " + response.data.newRecDefHash + ")" : " (follows prefix current)") +
                            ". " + response.data.warning);
                        // Reload page state
                        $scope.datasetSchemaPrefix = response.data.newPrefix;
                        $scope.dataset.datasetMapToPrefix = response.data.newPrefix;
                        $scope.dataset.recDefVersionHash = response.data.newRecDefHash || '';
                        $scope.recDef.current = response.data.newRecDefHash || '';
                        loadRecDefVersions();
                        loadDatasetMappingVersions();
                    }, function(error) {
                        modalAlert.error("Switch Prefix Failed",
                            (error.data && error.data.problem) || error.statusText);
                    });
                });
        };

        // Load default mappings list (filtered by dataset's schema prefix)
        // Returns a promise that resolves when mappings are loaded
        function loadDefaultMappings() {
            // Update datasetSchemaPrefix in case full data was loaded after initialization
            $scope.datasetSchemaPrefix = $scope.dataset.datasetMapToPrefix || '';

            return $http.get('/narthex/app/default-mappings').then(function(response) {
                var allPrefixes = response.data.prefixes || [];
                var mappingsList = [];

                // Flatten the nested structure into a list for the dropdown
                allPrefixes.forEach(function(prefixData) {
                    // Filter by dataset's schema prefix if set
                    if ($scope.datasetSchemaPrefix && prefixData.prefix !== $scope.datasetSchemaPrefix) {
                        return;
                    }
                    (prefixData.mappings || []).forEach(function(m) {
                        mappingsList.push({
                            value: prefixData.prefix + '/' + m.name,
                            prefix: prefixData.prefix,
                            name: m.name,
                            displayName: m.displayName,
                            label: prefixData.prefix.toUpperCase() + ' - ' + m.displayName,
                            versionCount: m.versionCount
                        });
                    });
                });

                $scope.mapping.defaultMappings = mappingsList;
            });
        }

        // Load dataset mapping versions
        function loadDatasetMappingVersions() {
            $http.get('/narthex/app/dataset/' + $scope.dataset.datasetSpec + '/mapping-versions').then(function(response) {
                $scope.mapping.datasetVersions = response.data.versions || [];
            });
        }

        // Expose refresh function to scope for refresh button
        $scope.refreshMappingVersions = function() {
            loadDatasetMappingVersions();
        };

        // Load versions for selected default mapping
        $scope.loadDefaultMappingVersions = function() {
            if (!$scope.mapping.selectedDefault) {
                $scope.mapping.defaultVersions = [];
                $scope.mapping.defaultPrefix = '';
                $scope.mapping.defaultName = '';
                return;
            }

            // Parse the combined value
            var parts = $scope.mapping.selectedDefault.split('/');
            $scope.mapping.defaultPrefix = parts[0];
            $scope.mapping.defaultName = parts[1];

            $http.get('/narthex/app/default-mappings/' + $scope.mapping.defaultPrefix + '/' + $scope.mapping.defaultName).then(function(response) {
                $scope.mapping.defaultVersions = (response.data.versions || []).map(function(v) {
                    v.label = v.hash + ' (' + new Date(v.timestamp).toLocaleDateString() + ')';
                    if (v.notes) v.label += ' - ' + v.notes;
                    return v;
                });
            });
        };

        $scope.updateMappingSource = function() {
            // Only auto-save when switching to manual (to clear default mapping)
            if ($scope.mapping.source === 'manual') {
                $scope.saveDefaultMappingSelection();
            }
        };

        $scope.saveDefaultMappingSelection = function() {
            var version = $scope.mapping.useSpecificVersion ? $scope.mapping.defaultVersion : 'latest';
            var payload = {
                source: $scope.mapping.source,
                prefix: $scope.mapping.defaultPrefix || null,
                name: $scope.mapping.defaultName || null,
                version: version
            };
            console.log('saveDefaultMappingSelection - payload:', payload);
            $http.post('/narthex/app/dataset/' + $scope.dataset.datasetSpec + '/set-mapping-source', payload).then(function(response) {
                console.log('saveDefaultMappingSelection - response:', response.data);
                if (response.data.success) {
                    modalAlert.info("Mapping Source Updated", "Mapping source has been saved successfully.");
                    // Reload dataset mapping versions to reflect any changes
                    loadDatasetMappingVersions();
                }
            }, function(error) {
                console.error('saveDefaultMappingSelection - error:', error);
                modalAlert.error("Error", "Failed to save mapping source: " + (error.data && error.data.problem || "Unknown error"));
            });
        };

        $scope.previewDefaultMapping = function() {
            if (!$scope.mapping.defaultPrefix || !$scope.mapping.defaultName) return;
            var version = $scope.mapping.useSpecificVersion && $scope.mapping.defaultVersion ? $scope.mapping.defaultVersion : 'latest';
            $http.get('/narthex/app/default-mappings/' + $scope.mapping.defaultPrefix + '/' + $scope.mapping.defaultName + '/xml/' + version).then(function(response) {
                openXmlPreviewModal(response.data, 'Default Mapping: ' + $scope.mapping.defaultPrefix.toUpperCase() + ' - ' + $scope.mapping.defaultName);
            });
        };

        // Preview current dataset mapping (from SIP uploads or default mapping)
        $scope.previewCurrentMapping = function() {
            // First, check if dataset has its own mapping versions
            if ($scope.mapping.datasetVersions && $scope.mapping.datasetVersions.length > 0) {
                var currentVersion = null;
                for (var i = 0; i < $scope.mapping.datasetVersions.length; i++) {
                    if ($scope.mapping.datasetVersions[i].isCurrent) {
                        currentVersion = $scope.mapping.datasetVersions[i].hash;
                        break;
                    }
                }
                if (!currentVersion) {
                    currentVersion = $scope.mapping.datasetVersions[0].hash;
                }
                $scope.previewDatasetMapping(currentVersion);
                return;
            }

            // If no dataset versions, check if a default mapping is configured
            if ($scope.mapping.source === 'default' && $scope.mapping.defaultPrefix && $scope.mapping.defaultName) {
                $scope.previewDefaultMapping();
                return;
            }

            // No mapping available
            modalAlert.warning("No Mapping", "No mapping is configured for this dataset. Select a default mapping or upload a SIP with a mapping.");
        };

        // Check if any mapping is available for preview
        $scope.hasAnyMapping = function() {
            var hasDatasetVersions = $scope.mapping.datasetVersions && $scope.mapping.datasetVersions.length > 0;
            var hasDefaultMapping = $scope.mapping.source === 'default' && $scope.mapping.defaultPrefix && $scope.mapping.defaultName;

            // Has own dataset mapping versions (from SIP uploads)
            if (hasDatasetVersions) {
                return true;
            }
            // Has a configured default mapping
            if (hasDefaultMapping) {
                return true;
            }
            return false;
        };

        $scope.previewDatasetMapping = function(hash) {
            $http.get('/narthex/app/dataset/' + $scope.dataset.datasetSpec + '/mapping-xml/' + hash).then(function(response) {
                openXmlPreviewModal(response.data, 'Dataset Mapping: ' + $scope.dataset.datasetSpec + ' (' + hash + ')');
            });
        };

        // Helper function to open XML preview modal with proper formatting
        function openXmlPreviewModal(xmlContent, title) {
            $modal.open({
                templateUrl: '/narthex/assets/templates/xml-preview-modal.html',
                controller: 'XmlPreviewModalCtrl',
                size: 'lg',
                resolve: {
                    xmlContent: function() { return xmlContent; },
                    title: function() { return title; }
                }
            });
        }

        $scope.rollbackToVersion = function(hash) {
            if (!confirm('Are you sure you want to rollback to this mapping version? This will create a new version and switch to manual mode.')) {
                return;
            }
            $http.post('/narthex/app/dataset/' + $scope.dataset.datasetSpec + '/rollback-mapping/' + hash).then(function(response) {
                if (response.data.success) {
                    $scope.mappingSource = 'manual';
                    loadDatasetMappingVersions();
                    modalAlert.info("Rollback Complete", "Successfully rolled back to version " + hash);
                }
            }, function(error) {
                modalAlert.error("Error", "Failed to rollback: " + (error.data && error.data.problem || "Unknown error"));
            });
        };

        // Count selected dataset mapping versions for comparison
        $scope.getDatasetSelectedCount = function() {
            if (!$scope.mapping.datasetVersions) return 0;
            return $scope.mapping.datasetVersions.filter(function(v) { return v.selected; }).length;
        };

        // Compare two selected dataset mapping versions
        $scope.compareDatasetVersions = function() {
            var selected = $scope.mapping.datasetVersions.filter(function(v) { return v.selected; });
            if (selected.length !== 2) return;

            // Sort by timestamp (older first)
            selected.sort(function(a, b) {
                return new Date(a.timestamp) - new Date(b.timestamp);
            });

            var spec = $scope.dataset.datasetSpec;
            var oldHash = selected[0].hash;
            var newHash = selected[1].hash;

            // Fetch both XMLs and show diff
            $http.get('/narthex/app/dataset/' + spec + '/mapping-xml/' + oldHash).then(function(oldResponse) {
                $http.get('/narthex/app/dataset/' + spec + '/mapping-xml/' + newHash).then(function(newResponse) {
                    $modal.open({
                        templateUrl: '/narthex/assets/templates/xml-diff-modal.html',
                        controller: 'XmlDiffModalCtrl',
                        size: 'lg',
                        resolve: {
                            oldXml: function() { return oldResponse.data; },
                            newXml: function() { return newResponse.data; },
                            title: function() {
                                return 'Compare: ' + oldHash + ' vs ' + newHash;
                            }
                        }
                    });
                });
            });
        };

        // Clear all dataset version selections
        $scope.clearDatasetVersionSelections = function() {
            if ($scope.mapping.datasetVersions) {
                $scope.mapping.datasetVersions.forEach(function(v) { v.selected = false; });
            }
        };

        function escapeHtml(text) {
            return text
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&#039;");
        }

        // Helper function to initialize mapping selection after loading options
        function initMappingSelection() {
            loadDefaultMappings().then(function() {
                // Restore selection from saved state after options are loaded
                if ($scope.mapping.defaultPrefix && $scope.mapping.defaultName) {
                    $scope.mapping.selectedDefault = $scope.mapping.defaultPrefix + '/' + $scope.mapping.defaultName;
                    $scope.loadDefaultMappingVersions();
                }
            });
            loadDatasetMappingVersions();
        }

        // Load mapping data when expanding dataset
        $scope.$watch('expanded', function(newVal) {
            if (newVal && $scope.leftTabOpen === 'mapping') {
                initMappingSelection();
            }
        });

        $scope.$watch('leftTabOpen', function(newVal) {
            if (newVal === 'mapping' && $scope.expanded) {
                initMappingSelection();
            }
        });

    };

    DatasetEntryCtrl.$inject = ["$rootScope", "$scope", "datasetListService", "$location", "$timeout", "$upload", "$routeParams", "modalAlert", "$http", "$modal"];

    /** Controls the sidebar and headers */
    var IndexCtrl = function ($rootScope, $scope, $location, $http) {

        $scope.initialize = function (orgId, sipCreatorLink, enableIncrementalHarvest, supportedDatasetTypes, enableDefaultMappings, enableDatasetDiscovery) {
            //console.log("Initializing index");
            $rootScope.orgId = orgId;
            $rootScope.sipCreatorLink = sipCreatorLink;
            $rootScope.enableIncrementalHarvest = enableIncrementalHarvest;
            $rootScope.supportedDatasetTypes = supportedDatasetTypes ? supportedDatasetTypes.split(",") : [];
            $rootScope.enableDefaultMappings = enableDefaultMappings === 'true';
            $scope.enableDefaultMappings = $rootScope.enableDefaultMappings;
            $rootScope.enableDatasetDiscovery = enableDatasetDiscovery === 'true';
            $scope.enableDatasetDiscovery = $rootScope.enableDatasetDiscovery;
            $scope.toggleBar = true;
            // Nav badge: new discoverable sets, from cached background
            // discovery — no visit to the discovery page needed.
            if ($rootScope.enableDatasetDiscovery) {
                $http.get('/narthex/app/discovery/summary').then(function (r) {
                    $rootScope.discoveryNewCount = (r.data && r.data.totalNewSets) || 0;
                }, function () { /* summary unavailable — badge stays hidden */ });
            }
        };

        $rootScope.sidebarNav = function (page, dataset) {

            var navlist = $('#sidebar-nav a');
            navlist.removeClass('active');

            if (page == '') {
                page = 'dataset-list'
            }
            console.log(page);
            switch (page) {
                case 'dataset-list':
                    if(dataset){
                        $location.search('dataset', dataset).hash(dataset).path('/');
                    }
                    else {
                        $location.path('/');
                    }
                    break;
                case 'stats':
                    $location.path('/stats');
                    break;
                case 'index-stats':
                    $location.path('/index-stats');
                    break;
                case 'trends':
                    $location.path('/trends');
                    break;
                case 'default-mappings':
                    $location.path('/default-mappings');
                    break;
                case 'recdefs':
                    $location.path('/recdefs');
                    break;
                case 'discovery':
                    $location.path('/discovery');
                    break;
                case 'sip-creator':
                    $location.path('/sip-creator');
                    break;
            }
            $('#nav-' + page).addClass('active');

        };

        $scope.toggleSidebar = function () {
            $scope.toggleBar = !$scope.toggleBar;
        };

        // Memory stats modal
        $scope.memoryStats = null;
        $scope.memoryStatsLoading = false;
        $scope.memoryStatsVisible = false;

        $scope.showMemoryStats = function() {
            $scope.memoryStatsVisible = true;
            $scope.memoryStatsLoading = true;
            $scope.memoryStats = null;

            $http.get('/narthex/app/memory-stats').then(
                function(response) {
                    $scope.memoryStats = response.data;
                    $scope.memoryStatsLoading = false;
                },
                function(error) {
                    $scope.memoryStatsLoading = false;
                    console.error('Failed to load memory stats:', error);
                }
            );
        };

        $scope.closeMemoryStats = function() {
            $scope.memoryStatsVisible = false;
        };

        $scope.resetMemoryStats = function() {
            $http.post('/narthex/app/memory-stats/reset').then(function() {
                $scope.showMemoryStats(); // Reload stats
            });
        };

        $scope.forceGC = function() {
            $http.post('/narthex/app/memory-stats/gc').then(function(response) {
                $scope.lastGCFreed = response.data.freedMB;
                $scope.showMemoryStats(); // Reload stats
            });
        };

    };

    IndexCtrl.$inject = ["$rootScope", "$scope", "$location", "$http"];

    /** Controls the SIP Creator Downloads page */
    var SipCreatorDownloadsCtrl = function ($scope, $http) {
        $scope.releases = [];
        $scope.snapshots = [];
        $scope.sources = {};
        // Also used when the API call itself fails, so the user always has a way to download.
        $scope.fallbackUrl = 'https://download.delving.io/build/sip-creator/';
        $scope.loading = true;
        $scope.error = null;
        $scope.activeTab = 'releases';

        // Load downloads on init
        $scope.loadDownloads = function(refresh) {
            $scope.loading = true;
            $scope.error = null;

            var url = '/narthex/api/sip-creator/downloads';
            if (refresh) {
                url += '?refresh=true';
            }

            $http.get(url).then(
                function(response) {
                    $scope.releases = response.data.releases || [];
                    $scope.snapshots = response.data.snapshots || [];
                    $scope.sources = response.data.sources || {};
                    if (response.data.fallbackUrl) {
                        $scope.fallbackUrl = response.data.fallbackUrl;
                    }

                    // Auto-expand first version in each list
                    if ($scope.releases.length > 0) {
                        $scope.releases[0].expanded = true;
                    }
                    if ($scope.snapshots.length > 0) {
                        $scope.snapshots[0].expanded = true;
                    }

                    $scope.loading = false;
                },
                function(error) {
                    $scope.error = "Failed to load downloads: " + (error.statusText || ("HTTP " + error.status));
                    $scope.sources = {};
                    $scope.loading = false;
                }
            );
        };

        $scope.refresh = function() {
            $scope.loadDownloads(true);
        };

        /**
         * True when a source's list is missing, empty or came from an earlier fetch
         * because the last one failed: the page then says so and links the download server.
         */
        $scope.sourceProblem = function(name) {
            var source = $scope.sources[name];
            return !$scope.loading && !$scope.error && (!source || !source.ok || $scope[name].length === 0);
        };

        $scope.setTab = function(tab) {
            $scope.activeTab = tab;
        };

        $scope.toggleVersion = function(version) {
            version.expanded = !version.expanded;
        };

        $scope.getOsIcon = function(os) {
            var icons = {
                'Linux': 'fa-linux',
                'macOS': 'fa-apple',
                'Windows': 'fa-windows',
                'universal': 'fa-coffee'
            };
            return icons[os] || 'fa-file';
        };

        // Initial load
        $scope.loadDownloads(false);
    };

    SipCreatorDownloadsCtrl.$inject = ["$scope", "$http"];

    return {
        IndexCtrl: IndexCtrl,
        DatasetListCtrl: DatasetListCtrl,
        DatasetEntryCtrl: DatasetEntryCtrl,
        SipCreatorDownloadsCtrl: SipCreatorDownloadsCtrl
    };

});
