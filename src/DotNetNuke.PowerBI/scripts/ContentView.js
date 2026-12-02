jQuery(function ($) {
    var app = app || {};
    var contexts = [];
    if (!dnn.vars)
        dnn.getVars();
    for (var i in dnn.vars) {
        if (i.startsWith("ViewContext_")) {
            contexts.push(JSON.parse(dnn.getVar(i)));
        }
    }

    function createTokenRenewal(context, getReport, config, onSessionLost) {
        var framework = $.ServicesFramework(context.ModuleId);
        var service = {
            controller: "EmbedToken",
            framework: framework,
            baseUrl: framework.getServiceRoot("PowerBI/Services")
        };
        var timer = null;
        var applicationTimer = null;
        var acceptedToken = config.accessToken;
        var renewing = false;
        var stopped = false;
        var paused = false;
        var retryDelay = 10000;
        var renewalAt = 0;
        // Timers can be paused while the device sleeps and resume without a visibility change,
        // so long delays are split and the wall clock is rechecked at least once a minute.
        var maxTimerDelay = 60000;
        // Embed token renewals can be further apart than the DNN forms authentication timeout,
        // and report interaction never reaches DNN, so the session is kept alive while visible.
        var keepAliveInterval = 5 * 60 * 1000;
        var lastKeepAlive = Date.now();

        function sessionLost() {
            stop();
            if (typeof onSessionLost === "function") {
                onSessionLost();
            }
        }

        function isPermanentFailure(error) {
            return !!error && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
        }

        function keepAlive() {
            if (!context.IsAuthenticated || document.hidden || Date.now() - lastKeepAlive < keepAliveInterval) {
                return;
            }
            lastKeepAlive = Date.now();
            $.ajax({
                url: service.baseUrl + service.controller + "/KeepAlive",
                type: "POST",
                beforeSend: framework.setModuleHeaders,
                timeout: 30000
            }).fail(function (error) {
                if (!stopped && error && (error.status === 401 || error.status === 403)) {
                    console.error("DNN session is no longer valid");
                    sessionLost();
                }
            });
        }

        function schedule(delay) {
            clearTimeout(timer);
            if (!stopped && !paused) {
                timer = setTimeout(check, Math.min(maxTimerDelay, Math.max(1000, delay)));
            }
        }

        function isTokenExpiredError(event) {
            var detail = event && event.detail;
            return !!detail && (detail.message === "TokenExpired" || detail.errorCode === "TokenExpired");
        }

        function onReportError(event) {
            if (isTokenExpiredError(event) && !stopped && !renewing) {
                renewalAt = 0;
                check();
            }
        }

        // Re-attached on every check: the report can be re-embedded and other code removes all
        // handlers of an event with report.off(eventName).
        function watchReport(report) {
            if (report && typeof report.on === "function" && typeof report.off === "function") {
                report.off("error", onReportError);
                report.on("error", onReportError);
            }
        }

        function setExpiration(expiration) {
            var expiresAt = Date.parse(expiration);
            if (!isFinite(expiresAt)) {
                stop();
                console.error("Power BI token expiration is invalid");
                return;
            }
            var remaining = Math.max(0, expiresAt - Date.now());
            renewalAt = expiresAt - Math.min(5 * 60 * 1000, remaining / 2);
            schedule(renewalAt - Date.now());
        }

        function failed(error) {
            renewing = false;
            if (stopped) { return; }
            if (isPermanentFailure(error)) {
                console.error("Power BI token renewal request is no longer valid");
                sessionLost();
                return;
            }
            console.error("Power BI token renewal failed; retrying");
            schedule(retryDelay);
            retryDelay = Math.min(retryDelay * 2, 60000);
        }

        function restoreAcceptedToken() {
            var token = acceptedToken;
            return Promise.resolve().then(function () {
                return getReport().setAccessToken(token);
            }).then(function () {
                if (!stopped && token !== acceptedToken) {
                    return restoreAcceptedToken();
                }
            });
        }

        function applyToken(token) {
            return new Promise(function (resolve, reject) {
                var pending = true;
                var report = getReport();
                function finish(error) {
                    if (!pending) { return; }
                    pending = false;
                    clearTimeout(applicationTimer);
                    applicationTimer = null;
                    if (error) { reject(error); } else { resolve(); }
                }
                applicationTimer = setTimeout(function () {
                    finish(new Error("Power BI token update timed out"));
                }, 30000);
                Promise.resolve().then(function () {
                    return report.setAccessToken(token);
                }).then(function () {
                    if (pending && !stopped && getReport() !== report) {
                        return getReport().setAccessToken(token);
                    }
                }).then(function () {
                    if (pending) {
                        acceptedToken = token;
                    } else if (!stopped && token !== acceptedToken) {
                        return restoreAcceptedToken();
                    }
                    finish();
                }).catch(function (error) {
                    finish(error || new Error("Power BI token update failed"));
                });
            });
        }

        function check() {
            if (stopped || paused || renewing) { return; }
            if (!document.documentElement.contains(getReport().element)) {
                stop();
                return;
            }
            watchReport(getReport());
            keepAlive();
            if (Date.now() < renewalAt) {
                schedule(renewalAt - Date.now());
                return;
            }
            renewing = true;
            clearTimeout(timer);
            $.ajax({
                url: service.baseUrl + service.controller + "/Renew",
                type: "POST",
                beforeSend: framework.setModuleHeaders,
                timeout: 30000,
                dataType: "json",
                contentType: "application/json; charset=UTF-8",
                data: JSON.stringify({
                    SettingsGroupId: context.SettingsGroupId,
                    Id: context.Id,
                    ContentType: context.ContentType
                })
            }).done(function (data) {
                if (stopped) { renewing = false; return; }
                if (!data || !data.token || !isFinite(Date.parse(data.expiration)) || Date.parse(data.expiration) <= Date.now()) {
                    failed();
                    return;
                }
                applyToken(data.token).then(function () {
                    if (stopped) { return; }
                    config.accessToken = data.token;
                    context.Token = data.token;
                    context.Expiration = data.expiration;
                    renewing = false;
                    retryDelay = 10000;
                    setExpiration(data.expiration);
                }).catch(failed);
            }).fail(failed);
        }

        function visible() {
            if (!document.hidden) { check(); }
        }

        function pause() {
            paused = true;
            clearTimeout(timer);
        }

        function resume() {
            paused = false;
            check();
        }

        function stop() {
            stopped = true;
            clearTimeout(timer);
            clearTimeout(applicationTimer);
            document.removeEventListener("visibilitychange", visible);
            window.removeEventListener("focus", visible);
            window.removeEventListener("pagehide", pause);
            window.removeEventListener("pageshow", resume);
        }

        document.addEventListener("visibilitychange", visible);
        window.addEventListener("focus", visible);
        window.addEventListener("pagehide", pause);
        window.addEventListener("pageshow", resume);
        setExpiration(context.Expiration);
    }

    function parseRepeatTime(time) {
        var hours = 0, minutes = 0;
        if (time && time.length >= 5) {
            hours = parseInt(time.substring(0, 2), 10) || 0;
            minutes = parseInt(time.substring(3, 5), 10) || 0;
        }
        var ampm = hours >= 12 ? 'PM' : 'AM';
        var hour12 = hours % 12;
        if (hour12 === 0) {
            hour12 = 12;
        }
        var allowedMinutes = [0, 15, 30, 45];
        var snapped = allowedMinutes.reduce(function (prev, curr) {
            return Math.abs(curr - minutes) < Math.abs(prev - minutes) ? curr : prev;
        }, 0);
        return {
            hour: ('0' + hour12).slice(-2),
            minute: ('0' + snapped).slice(-2),
            ampm: ampm
        };
    }

    function composeRepeatTime(hour12, minute, ampm) {
        var h = parseInt(hour12, 10) % 12;
        if (ampm === 'PM') {
            h += 12;
        }
        return ('0' + h).slice(-2) + ':' + minute + ':00';
    }

    function SubscriptionModel(p, id, portalId, reportId, groupId, name, startDate, endDate, repeatPeriod, repeatTime, timeZone, emailSubject, message, reportPages, enabled, users, roles, moduleId, includeMyChanges, myChangesState, myChangesUpdatedOn, weeklyDays, monthlyDays, lastDayOfMonth, ownerDisplayName) {
        var that = this;
        var parent = p;
        this.id = ko.observable(id);
        this.portalId = ko.observable(portalId);
        this.reportId = ko.observable(reportId);
        this.groupId = ko.observable(groupId);
        this.moduleId = ko.observable(moduleId);
        this.name = ko.observable(name).extend({ required: true });
        this.ownerDisplayName = ko.observable(ownerDisplayName || '');
        this.startDate = ko.observable(startDate).extend({ required: true });
        this.endDate = ko.observable(endDate).extend({ required: true });
        this.repeatPeriod = ko.observable(repeatPeriod).extend({ required: true });
        this.weeklyDays = ko.observableArray(weeklyDays === null && id !== -1
            ? [new Date(startDate).getUTCDay().toString()]
            : (weeklyDays || '').split(',').filter(Boolean));
        this.monthlyDays = ko.observable(monthlyDays === null && id !== -1
            ? new Date(startDate).getUTCDate().toString() : (monthlyDays || ''));
        this.monthlyMode = ko.observable(lastDayOfMonth || id === -1 ? 'last' : 'days');
        this.scheduleError = ko.observable('');
        this.toggleWeeklyDay = function (day) {
            if (that.weeklyDays.indexOf(day) === -1) {
                that.weeklyDays.push(day);
            } else {
                that.weeklyDays.remove(day);
            }
            that.scheduleError('');
        };
        this.monthlyMode.subscribe(function () { that.scheduleError(''); });
        this.monthlyDays.subscribe(function () { that.scheduleError(''); });
        this.validateSchedule = function () {
            if (that.repeatPeriod() === 'Weekly' && !that.weeklyDays().length) {
                that.scheduleError('Weekly');
                return false;
            }
            if (that.repeatPeriod() === 'Monthly' && that.monthlyMode() === 'days') {
                var parts = (that.monthlyDays() || '').split(',');
                if (!parts.length || parts.some(function (part) {
                    var match = /^([1-9]|[12][0-9]|3[01])(?:-([1-9]|[12][0-9]|3[01]))?$/.exec(part.trim());
                    return !match || (match[2] && Number(match[1]) > Number(match[2]));
                })) {
                    that.scheduleError('Monthly');
                    return false;
                }
            }
            that.scheduleError('');
            return true;
        };
        this.repeatTime = ko.observable(repeatTime).extend({ required: true });
        this.timeZone = ko.observable(timeZone).extend({ required: true });
        this.emailSubject = ko.observable(emailSubject).extend({ required: true });
        this.message = ko.observable(message).extend({ required: true });
        this.enabled = ko.observable(enabled)
        this.includeMyChanges = ko.observable(includeMyChanges || false);
        this.myChangesState = ko.observable(myChangesState || '');
        this.myChangesError = ko.observable(false);
        this.myChangesUpdatedOn = ko.observable(myChangesUpdatedOn || null);
        this.myChangesStateText = ko.computed(function () {
            var value = that.myChangesUpdatedOn();
            if (!value) {
                return '';
            }
            var date = new Date(value);
            return isNaN(date.getTime()) ? value : date.toLocaleString();
        });
        this.users = ko.observableArray(users);
        this.roles = ko.observableArray(roles);
        this.reportPages = ko.observableArray(reportPages);
        this.pagesArray = ko.observableArray(parent.pagesArray().slice());
        this.editUserSearchQuery = ko.observable('');
        this.editRoleSearchQuery = ko.observable('');
        this.addedUsers = ko.observableArray(users.slice());
        this.addedRoles = ko.observableArray(roles.slice());
        this.addedPages = ko.observableArray(reportPages.slice());
        this.repeatTimeFormatted = ko.computed(function () {
            var time = that.repeatTime() || '';
            var hours = parseInt(time.substring(0, 2), 10) || 0;
            var minutes = time.substring(3, 5) || '00';
            var ampm = hours >= 12 ? 'PM' : 'AM';

            // Convert hours from 24-hour to 12-hour format 
            if (hours > 12) {
                hours -= 12;
            }
            if (hours === 0) {
                hours = 12;
            }

            // Add leading zero for single-digit hours
            if (hours < 10) {
                hours = '0' + hours;
            }

            return hours + ':' + minutes + ' ' + ampm;
        });

        // Repeat time split into 3 dropdowns: hour (1-12), minute (00/15/30/45), AM/PM.
        this.repeatHourOptions = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
        this.repeatMinuteOptions = ['00', '15', '30', '45'];
        this.repeatAmPmOptions = ['AM', 'PM'];
        var parsedRepeatTime = parseRepeatTime(repeatTime);
        this.repeatHour = ko.observable(parsedRepeatTime.hour);
        this.repeatMinute = ko.observable(parsedRepeatTime.minute);
        this.repeatAmPm = ko.observable(parsedRepeatTime.ampm);
        this.syncRepeatTime = function () {
            that.repeatTime(composeRepeatTime(that.repeatHour(), that.repeatMinute(), that.repeatAmPm()));
        };
        this.repeatHour.subscribe(this.syncRepeatTime);
        this.repeatMinute.subscribe(this.syncRepeatTime);
        this.repeatAmPm.subscribe(this.syncRepeatTime);
        // Keep repeatTime aligned with the dropdowns from the start.
        this.syncRepeatTime();

        // Error group for editing a subscription.
        this.editSubscriptionErrors = ko.validation.group({
            name: this.name,
            startDate: this.startDate,
            endDate: this.endDate,
            repeatPeriod: this.repeatPeriod,
            repeatTime: this.repeatTime,
            timeZone: this.timeZone,
            emailSubject: this.emailSubject,
            message: this.message,
        });

        this.searchTimeout = null;
        this.availableUsers = ko.observableArray([]);
        this.editUserSearchQuery.subscribe(function (newValue) {
            var users = [];
            query = newValue.toLowerCase();
            if (query == null || query == "") {
                that.availableUsers(users)
                return;
            }
            let params = {
                searchName: query,
                workspaceId: that.groupId(),
                reportId: that.reportId(),
            }
            if (that.searchTimeout)
                clearTimeout(that.searchTimeout);
            that.searchTimeout = setTimeout(function () {
                that.searchTimeout = null;
                Common.Call("GET", "SearchUsers", parent.subscriptionsService, params,
                    function (data) {
                        if (data.Success) {
                            users = data.Data.filter(user => {
                                return !that.addedUsers().some(selectedUser => selectedUser.UserID === user.UserID);
                            });
                            that.availableUsers(users)
                        }
                    },
                    function (error) {
                        console.log(error);
                    },
                    function () {
                    });
            }, 500);
        });

        this.availableRoles = ko.observableArray([]);
        this.editRoleSearchQuery.subscribe(function (newValue) {
            var roles = [];
            query = newValue.toLowerCase();
            if (query == null || query == "") {
                that.availableRoles(roles)
                return;
            }
            let params = {
                searchName: query,
                workspaceId: that.groupId(),
                reportId: that.reportId(),
            }
            if (that.searchTimeout)
                clearTimeout(that.searchTimeout);
            that.searchTimeout = setTimeout(function () {
                Common.Call("GET", "SearchRoles", parent.subscriptionsService, params,
                    function (data) {
                        if (data.Success) {
                            roles = data.Data.filter(role => {
                                return !that.addedRoles().some(selectedRole => selectedRole.RoleID === role.RoleID);
                            });
                            that.availableRoles(roles)
                        }
                    },
                    function (error) {
                        console.log(error);
                    },
                    function () {
                    });
            }, 500);
        });
        this.availablePages = ko.computed(function () {
            return that.pagesArray().filter(function (page) {
                return !that.addedPages().some(selectedPage => selectedPage.name === page.name)
            });
        });

        this.editing = ko.observable(false);
        this.startEditing = function () {
            that.editing(true);
            parent.editing(true);            setTimeout(function () {
                $('input[type=checkbox]').dnnCheckbox(); //workaround to display the checkboxes
            }, 0);
        };

        this.addUserToSubscription = function (user) {
            that.addedUsers.push(user);
            that.availableUsers.remove(user);
            that.editUserSearchQuery('');
        };
        this.addRoleToSubscription = function (role) {
            that.addedRoles.push(role);
            that.availableRoles.remove(role);
            that.editRoleSearchQuery('');
        };
        this.addPageToSubscription = function (page) {
            that.addedPages.push(page);
        }
        this.removeUserFromSubscription = function (user) {
            that.addedUsers.remove(user);
            that.availableUsers.push(user);
        };
        this.removeRoleFromSubscription = function (role) {
            that.addedRoles.remove(role);
            that.availableRoles.push(role);
        };
        this.removePageFromSubscription = function (page) {
            that.addedPages.remove(page);
        }
        // Method to cancel editing
        this.cancelEditing = function () {

            that.name(name);
            that.startDate(startDate);
            that.endDate(endDate);
            that.repeatPeriod(repeatPeriod);
            that.weeklyDays(weeklyDays === null && id !== -1 ? [new Date(startDate).getUTCDay().toString()] : (weeklyDays || '').split(',').filter(Boolean));
            that.monthlyDays(monthlyDays === null && id !== -1 ? new Date(startDate).getUTCDate().toString() : (monthlyDays || ''));
            that.monthlyMode(lastDayOfMonth || id === -1 ? 'last' : 'days');
            that.scheduleError('');
            var resetTime = parseRepeatTime(repeatTime);
            that.repeatHour(resetTime.hour);
            that.repeatMinute(resetTime.minute);
            that.repeatAmPm(resetTime.ampm);
            that.repeatTime(repeatTime);
            that.timeZone(timeZone);
            that.emailSubject(emailSubject);
            that.message(message);
            that.enabled(enabled);
            that.addedUsers(users.slice());
            that.addedRoles(roles.slice());
            that.addedPages(reportPages.slice());
            
            // Set editing state back to false
            that.editing(false);
            parent.editing(false);
        };

        this.editSubscription = function () {
            if (parent.runNowTimer || parent.runNowPoll) { parent.stopRunNow(); }
            parent.runNowStatus('');
            that.startEditing();
            parent.selectedSubscription(that);
        };

        this.deleteSubscription = function () {
            let params = {
                Id: that.id(),
                ReportId: that.reportId(),
                groupId: that.groupId(),
            };
            var confirmed = confirm("Are you sure you want to delete " + that.name() + " subscription?");
            if (confirmed) {
                Common.Call("POST", "DeleteSubscription", parent.subscriptionsService, params,
                    function (data) {
                        if (data.Success) {
                            parent.createSubscriptionList();
                        }
                        else {
                            alert(data.ErrorMessage);
                        }
                    },
                    function (error) {
                        console.log(error);
                    },
                    function () {
                    });
            }
        };
    }
    function BookmarkModel(p, id, name, displayName, state, reportId) {
        var that = this;
        var parent = p;
        this.id = ko.observable(id);
        this.name = ko.observable(name);
        this.displayName = ko.observable(displayName);
        this.state = ko.observable(state);
        this.reportId = ko.observable(reportId);

        this.bookmarkClass = ko.computed(function () {
            return "" + (parent.selectedBookmark() && typeof parent.selectedBookmark().id === "function" && parent.selectedBookmark().id() === that.id() ? " selected" : "");
        });
    }

    function ExportItemModel(id, createdDateTime, lastActionDateTime, reportId, reportName, status, percentComplete, resourceLocation, resourceFileExtension, expirationTime) {
        var that = this;
        this.id = ko.observable(id);
        this.createdDateTime = ko.observable(createdDateTime);
        this.lastActionDateTime = ko.observable(lastActionDateTime);
        this.reportId = ko.observable(reportId);
        this.reportName = ko.observable(reportName);
        this.status = ko.observable(status);
        this.percentComplete = ko.observable(percentComplete);
        this.resourceLocation = ko.observable(resourceLocation);
        this.resourceFileExtension = ko.observable(resourceFileExtension);
        this.expirationTime = ko.observable(expirationTime);
        this.interval = null;
        this.exportStatusClass = ko.computed(function () {
            switch (that.status()) {
                case "Succeeded": return "succeeded";
                case "Failed": return "failed";
                default: return "exporting";
            }
        });
    }

    app.View = function (c) {
        var that = this;
        var context = c;

        //Bookmarks
        this.bookmarksArray = ko.observableArray([]);
        this.selectedBookmark = ko.observable(null);
        this.newBookmarkName = ko.observable('').extend({ required: true });
        this.bookmarksService = {
            path: "PowerBI/Services",
            controller: "Bookmarks",
            framework: $.ServicesFramework(context.ModuleId)
        }
        this.bookmarksService.baseUrl = that.bookmarksService.framework.getServiceRoot(that.bookmarksService.path);

        // Subscriptions
        this.subscriptionsArray = ko.observableArray([]);
        // Dashboards have no report pages, so ReportPages comes back null from the server.
        this.pagesArray = ko.observableArray(context.ReportPages && context.ReportPages.Value ? context.ReportPages.Value.map(function (page) {
            return { name: page.Name, displayName: page.DisplayName };
        }) : []);
        this.selectedSubscription = ko.observable();


        this.editing = ko.observable(false);

        this.subscriptionsService = {
            path: "PowerBI/Services",
            controller: "Subscription",
            framework: $.ServicesFramework(context.ModuleId)
        }
        this.subscriptionsService.baseUrl = that.subscriptionsService.framework.getServiceRoot(that.subscriptionsService.path);

        this.exportsService = {
            path: "PowerBI/Services",
            controller: "Exports",
            framework: $.ServicesFramework(context.ModuleId)
        }
        this.exportsService.baseUrl = that.exportsService.framework.getServiceRoot(that.exportsService.path);


        this.searchTimeout = null;

        this.createSubscriptionList = function () {
            let params = {
                workspaceId: that.report.config.groupId,
                reportId: context.Id
            }
            Common.Call("GET", "GetSubscriptions", that.subscriptionsService, params,
                function (data) {
                    if (data.Success) {
                        var subscriptions = [];

                        data.Data.forEach(subscription => {
                            var reportPageNames = subscription.ReportPages.split(',');
                            var reportPages = reportPageNames.map(function (pageName) {
                                var correspondingPage = that.pagesArray().find(function (page) {
                                    return page.name === pageName;
                                });

                                return correspondingPage ? correspondingPage : null;
                            })
                                .filter(function (page) {
                                    return page !== null; // Remove null values (non-existing pages)
                                });

                            var b = new SubscriptionModel(
                                that,
                                subscription.Id,
                                subscription.PortalId,
                                subscription.ReportId,
                                subscription.GroupId,
                                subscription.Name,
                                new Date(subscription.StartDate.split('T')[0]).toISOString().split('T')[0],
                                new Date(subscription.EndDate.split('T')[0]).toISOString().split('T')[0],
                                subscription.RepeatPeriod,
                                subscription.RepeatTime,
                                subscription.TimeZone,
                                subscription.EmailSubject,
                                subscription.Message,
                                reportPages,
                                subscription.Enabled,
                                JSON.parse(subscription.Users),
                                JSON.parse(subscription.Roles),
                                context.ModuleId,
                                subscription.IncludeMyChanges,
                                subscription.MyChangesState,
                                subscription.MyChangesUpdatedOn,
                                subscription.WeeklyDays,
                                subscription.MonthlyDays,
                                subscription.LastDayOfMonth,
                                subscription.OwnerDisplayName,
                            );
                            subscriptions.push(b);
                        });
                        that.subscriptionsArray(subscriptions);
                    }
                    else {
                        that.subscriptionsArray([]);
                    }
                },
                function (error) {
                    console.log(error);
                },
                function () {
                });
        }

        this.createBookmarksList = function () {
            let params = {
                reportId: context.Id
            }

            Common.Call("GET", "GetBookmarks", that.bookmarksService, params,
                function (data) {
                    if (data.Success) {
                        var bookmarks = [];
                        data.Data.forEach(bookmark => {
                            var b = new BookmarkModel(that, bookmark.Id, "bookmark_" + bookmark.Id, bookmark.DisplayName, bookmark.State, context.Id);
                            bookmarks.push(b);
                        });
                        that.bookmarksArray(bookmarks);
                        // Set first bookmark active
                        if (bookmarks.length > 0 && !that.rememberReportState) {
                            // Apply first bookmark state
                            that.onBookmarkClicked(bookmarks[0]);
                        }
                    }
                },
                function (error) {
                    console.log("error");
                },
                function () {
                });
        }
        // set validation group
        this.errors = ko.validation.group(that);

        // Get models. models contains enums that can be used.
        this.models = window['powerbi-client'].models;
        this.isMobile = window.innerWidth < 425 || window.innerHeight < 425;
        this.isLandscape = window.innerWidth > window.innerHeight;
        this.defaultHeight = context.Height.toString();
        this.pageName = context.PageName;
        this.overrideVisualHeaderVisibility = context.OverrideVisualHeaderVisibility;
        this.overrideFilterPaneVisibility = context.OverrideFilterPaneVisibility;
        this.applicationInsightsEnabled = context.ApplicationInsightsEnabled;
        this.config = {
            type: context.ContentType,
            tokenType: that.models.TokenType.Embed,
            accessToken: context.Token,
            embedUrl: context.EmbedUrl,
            id: context.Id,
            permissions: context.CanEdit ? that.models.Permissions.All : that.models.Permissions.Read,
            viewMode: that.models.ViewMode.View,
            settings: {
                navContentPaneEnabled: context.NavPaneVisible,
                localeSettings: {
                    language: context.CurrentLocale.Code ?? context.Locale,
                    formatLocale: context.CurrentLocale.Code ?? context.Locale
                },
            },
            pageName: context.PageName
        };

        if (context.RememberReportState && context.ReportState) {
            this.config.bookmark = { state: context.ReportState };
        }

        if (this.overrideVisualHeaderVisibility) {
            that.config.settings.visualSettings = {
                visualHeaders: [
                    {
                        settings: {
                            visible: context.VisualHeaderVisible
                        }
                    }
                ]
            }
        }

        //override filter pane
        if (context.overrideFilterPaneVisibility) {
            that.config.settings.filterPaneEnabled = context.FilterPaneVisible && !that.isMobile;
        }

        // Get a reference to the embedded report HTML element
        this.reportContainer = $('#embedContainer_' + context.ModuleId)[0];

        if (!that.isMobile && that.isLandscape) {
        var h = that.defaultHeight !== '' ? that.defaultHeight : window.innerHeight - 50 - 20 - 39 - 20 - 10;

            $('#embedContainer_' + context.ModuleId).css("height", h + "px");
        }
    
        if (this.overrideFilterPaneVisibility) {
            that.config.settings.panes = {
                filters: {
                    visible: context.FilterPaneVisible && !that.isMobile, // hide filter pane
                }
            }
        }

        // Dashboards don't support report-only features (bookmarks, pages, phased render),
        // so embed them with powerbi.embed() and skip that report-specific logic.
        this.isDashboard = context.ContentType === "dashboard";
        this.rememberReportState = context.RememberReportState && !this.isDashboard;
        this.reportStateReady = false;
        this.defaultBookmarkApplied = false;
        this.reportStateRestored = !!context.ReportState;
        this.reportStateTimer = null;
        this.reportStateSaving = false;
        this.reportStateDirty = false;
        this.reportStateSavePromise = Promise.resolve();
        this.resettingReportState = false;

        this.saveReportState = function () {
            if (that.reportStateSaving) {
                return that.reportStateSavePromise;
            }
            if (!that.reportStateDirty) {
                return Promise.resolve();
            }
            that.reportStateDirty = false;
            that.reportStateSaving = true;
            that.reportStateSavePromise = that.report.bookmarksManager.capture().then(function (bookmark) {
                if (!bookmark || !bookmark.state) {
                    throw new Error('Could not capture report state');
                }
                return new Promise(function (resolve, reject) {
                    Common.Call("POST", "SaveReportState", that.bookmarksService,
                        { reportId: context.Id, state: bookmark.state },
                        function (data) {
                            if (data.Success) { resolve(); }
                            else { reject(new Error('Could not save report state')); }
                        },
                        reject,
                        function () {});
                });
            }).then(function () {
                that.reportStateSaving = false;
                if (that.reportStateDirty) { that.queueReportState(); }
            }, function (error) {
                that.reportStateSaving = false;
                if (that.reportStateDirty) { that.queueReportState(); }
                throw error;
            });
            return that.reportStateSavePromise;
        };

        this.queueReportState = function () {
            if (!that.rememberReportState || !that.reportStateReady || that.resettingReportState) { return; }
            that.reportStateDirty = true;
            clearTimeout(that.reportStateTimer);
            that.reportStateTimer = setTimeout(function () {
                that.saveReportState().catch(function (error) { console.log(error); });
            }, 750);
        };

        this.flushReportState = function () {
            if (!that.rememberReportState || !that.reportStateReady) { return Promise.resolve(); }
            clearTimeout(that.reportStateTimer);
            return that.reportStateSavePromise.catch(function (error) { console.log(error); }).then(function () {
                that.reportStateDirty = true;
                return that.saveReportState();
            });
        };

        this.applyDefaultBookmark = function () {
            if (that.rememberReportState && that.reportStateReady && !that.reportStateRestored && !that.defaultBookmarkApplied && that.bookmarksArray().length) {
                that.defaultBookmarkApplied = true;
                that.onBookmarkClicked(that.bookmarksArray()[0]);
            }
        };

        // Embed the report and display it within the div container.
        // Reports use phased embedding (load + render); dashboards must use embed() because
        // the Dashboard component has no render() method and would otherwise stay blank.
        this.report = that.isDashboard
            ? powerbi.embed(that.reportContainer, that.config)
            : powerbi.load(that.reportContainer, that.config);

        createTokenRenewal(context, function () { return that.report; }, that.config, function () {
            $('#pbiSessionExpired_' + context.ModuleId).show();
        });

        if (!that.isDashboard) {
            //Getreport bookmarks
            this.report.bookmarksManager.getBookmarks()
                .then(function (bookmarks) {
                    // Create bookmarks list from the existing report bookmarks 
                    that.updateBookmarksList(bookmarks);
                });
        }
        this.trackEvent = function (eventName, data) {
            if (that.applicationInsightsEnabled && typeof appInsights !== "undefined") {
                let userId = "-1";
                if (dnn.getVar("dnn_current_userid") !== undefined) {
                    userId = dnn.getVar("dnn_current_userid");
                    appInsights.setAuthenticatedUserContext(userId);
                }
                appInsights.trackEvent({
                    name: "PowerBI_" + eventName,
                    properties: {
                        reportId: that.report.config.id,
                        groupId: that.report.config.groupId,
                        userId: userId,
                        url: document.URL,
                        data: eventName === "pageChanged" && data.newPage ?
                            {
                                report: {
                                    id: that.report.config.id,
                                    displayName: ""
                                },
                                page: {
                                    name: data.newPage.name,
                                    displayName: data.newPage.displayName
                                }
                            }
                            : data
                    }
                });

            }
        }

        this.registerTelemetryEvents = function () {
            that.report.allowedEvents.forEach(e => {
                that.report.off(e);
                that.report.on(e, function (event) {
                    that.trackEvent(e, event.detail);
                });
            });
        };
        this.registerTelemetryEvents();

        this.registerReportStateEvents = function () {
            if (!that.rememberReportState) { return; }
            ["dataSelected", "pageChanged", "filtersApplied", "visualClicked", "selectionChanged", "bookmarkApplied", "commandTriggered"].forEach(function (eventName) {
                that.report.on(eventName, that.queueReportState);
            });
            that.report.on("rendered", function () {
                if (!that.reportStateReady) {
                    that.reportStateReady = true;
                    if (that.resettingReportState) {
                        that.resettingReportState = false;
                        that.reportStateDirty = true;
                        that.saveReportState().catch(function (error) { console.log(error); });
                    } else {
                        that.applyDefaultBookmark();
                    }
                }
            });
            that.report.on("error", function (event) {
                if (that.resettingReportState) {
                    that.resettingReportState = false;
                    that.reportStateReady = true;
                    console.log(event.detail);
                }
            });
        };
        this.registerReportStateEvents();

        this.setCustomLayout = function () {
            that.config.settings.layoutType = that.models.LayoutType.Custom;
            that.config.settings.customLayout = {
                displayOption: that.models.DisplayOption.FitToWidth,
                width: "100%",
                height: "100%"
            }
            that.config.settings.panes = {
                pageNavigation: {
                    visible: false
                },
            }
        }

        this.report.on("loaded", async function () {
            if (that.isDashboard) {
                return;
            }
            if (that.isMobile && that.config.settings.layoutType != that.models.LayoutType.MobilePortrait) {
                var page = await that.report.getActivePage()
                const hasLayout = await page.hasLayout(that.models.LayoutType.MobilePortrait);
                if (hasLayout) {
                    that.config.settings.layoutType = that.models.LayoutType.MobilePortrait;
                    await powerbi.reset(that.reportContainer);
                    that.report = powerbi.embed(that.reportContainer, that.config);
                    that.registerReportStateEvents();
                } else {
                    if (that.config.settings.layoutType != that.models.LayoutType.Custom) {
                        that.setCustomLayout();
                        await powerbi.reset(that.reportContainer);
                        that.report = powerbi.embed(that.reportContainer, that.config);
                        that.registerReportStateEvents();
                    }
                }
            }
            else {
                await that.report.render();
            }
        })

        this.createBookmarksList = function () {
            let params = {
                reportId: context.Id
            }

            Common.Call("GET", "GetBookmarks", that.bookmarksService, params,
                function (data) {
                    if (data.Success) {
                        var bookmarks = [];
                        data.Data.forEach(bookmark => {
                            var b = new BookmarkModel(that, bookmark.Id, "bookmark_" + bookmark.Id, bookmark.DisplayName, bookmark.State, context.Id);
                            bookmarks.push(b);
                        });
                        that.bookmarksArray(bookmarks);
                        that.applyDefaultBookmark();
                        // Set first bookmark active
                        if (bookmarks.length > 0 && !that.rememberReportState) {
                            // Apply first bookmark state
                            that.onBookmarkClicked(bookmarks[0]);
                        }
                    }
                },
                function (error) {
                    console.log("error");
                },
                function () {
                });
        }

        this.updateBookmarksList = function (bookmarks) {
            // Set bookmarks array to the report's fetched bookmarks
            that.bookmarksArray(bookmarks);
            that.applyDefaultBookmark();
            // Set first bookmark active
            if (bookmarks.length > 0 && !that.rememberReportState) {
                that.selectedBookmark(bookmarks[0].name);

                // Apply first bookmark state
                that.onBookmarkClicked(bookmarks[0]);
            }
        }

        this.onBookmarkClicked = function (element) {
            // Set the clicked bookmark as active
            that.selectedBookmark(element);

            // Apply the bookmark state
            var state = typeof element.state === "function" ? element.state() : element.state;
            that.report.bookmarksManager.applyState(state).then(that.queueReportState);
        }

        // Capture new bookmark of the current state and update the bookmarks list
        this.onBookmarkCaptureClicked = function () {
            // check if the new bookmark name is valid
            if (that.errors().length > 0) {
                that.errors.showAllMessages(true);
            } else {
                // Capture the report's current state
                that.report.bookmarksManager.capture()
                    .then(function (capturedBookmark) {
                        // Build bookmark element
                        let bookmark = {
                            name: "bookmark_" + that.newBookmarkName(),
                            displayName: that.newBookmarkName(),
                            state: capturedBookmark.state,
                            reportId: context.Id
                        }
                        Common.Call("POST", "SaveBookmark", that.bookmarksService, bookmark,
                            function (data) {
                                if (data.Success) {
                                    that.newBookmarkName('');
                                    that.errors.showAllMessages(false);
                                    var b = new BookmarkModel(that, data.Data, "bookmark_" + data.Data, bookmark.displayName, bookmark.state, bookmark.reportId);
                                    that.bookmarksArray.push(b);
                                    that.selectedBookmark(b);
                                }
                            },
                            function (error) {
                                console.log("error");
                            },
                            function () {
                            });
                    });
            }
        }

        this.deleteBookmark = function (element) {
            let bookmark = {
                id: element.id()
            };

            Common.Call("POST", "DeleteBookmark", that.bookmarksService, bookmark,
                function (data) {
                    if (data.Success) {
                        that.bookmarksArray.remove(element);
                    }
                },
                function (error) {
                    console.log("error");
                },
                function () {
                }
            );
        }

        // Subscriptions
        this.openLateralTab = function () {
            $(".pbi-overlay").css("display", "block");
            $(".lateral-tab").css("width", "450px");
            that.createSubscriptionList();
        }

        this.closeLateralTab = function () {
            $(".lateral-tab").css("width", "0");
            $(".pbi-overlay").css("display", "none");
        }


        this.cancelEditing = function (subscription) {
            if (that.runNowTimer || that.runNowPoll) { that.stopRunNow(); }
            that.runNowStatus('');
            if (subscription.id() == -1) {
                that.subscriptionsArray.splice(that.subscriptionsArray.indexOf(subscription), 1);
            }
            else {
                subscription.cancelEditing();
            }
            that.editing(false);
            that.selectedSubscription(null);
        };
        this.addNewSubscription = function () {
            if (that.runNowTimer || that.runNowPoll) { that.stopRunNow(); }
            that.runNowStatus('');
            var b = new SubscriptionModel(
                that,
                -1,
                context.PortalId,
                that.report.config.id,
                that.report.config.groupId,
                "",
                "",
                "",
                "",
                "",
                context.PreferredTimeZone.Id,
                "",
                "",
                [],
                false,
                [],
                [],
                context.ModuleId,
                false,
                "",
                null,
                '',
                '',
                true,
            );
            that.subscriptionsArray.push(b);
            b.editSubscription();
        }

        // My changes (subscription bookmark): preview applies the stored state to the live report,
        // update captures the current report state and stores it for the subscription.
        this.previewMyChanges = function (subscription) {
            if (!subscription || !subscription.myChangesState()) {
                return;
            }
            if (that.report && that.report.bookmarksManager) {
                that.report.bookmarksManager.applyState(subscription.myChangesState());
            }
        };

        this.updateMyChanges = function (subscription) {
            if (!subscription || !that.report || !that.report.bookmarksManager) {
                return;
            }
            that.report.bookmarksManager.capture()
                .then(function (capturedBookmark) {
                    subscription.myChangesState(capturedBookmark.state);
                    subscription.myChangesUpdatedOn(new Date().toISOString());
                    // Persist immediately only for already-saved subscriptions; new ones store the
                    // state on save.
                    if (subscription.id() !== -1) {
                        let params = {
                            Id: subscription.id(),
                            ReportId: subscription.reportId(),
                            GroupId: subscription.groupId(),
                            MyChangesState: subscription.myChangesState(),
                        };
                        Common.Call("POST", "SaveMyChanges", that.subscriptionsService, params,
                            function (data) {
                                if (data.Success && data.UpdatedOn) {
                                    subscription.myChangesUpdatedOn(data.UpdatedOn);
                                }
                            },
                            function (error) {
                                console.log(error);
                            },
                            function () {
                            });
                    }
                })
                .catch(function (error) {
                    console.log(error);
                });
        };

        this.captureSubscriptionState = function (subscription) {
            if (!subscription.includeMyChanges()) { return Promise.resolve(); }
            if (!that.report || !that.report.bookmarksManager) {
                subscription.myChangesError(true);
                return Promise.reject(new Error('Report bookmarks are unavailable'));
            }
            return that.report.bookmarksManager.capture().then(function (bookmark) {
                if (!bookmark || !bookmark.state) {
                    throw new Error('Report state is empty');
                }
                subscription.myChangesState(bookmark.state);
                subscription.myChangesUpdatedOn(new Date().toISOString());
                subscription.myChangesError(false);
            }).catch(function (error) {
                subscription.myChangesError(true);
                throw error;
            });
        };

        this.saveEditedSubscription = async function (subscription) {

            if (!subscription.validateSchedule()) { return; }
            if (subscription.editSubscriptionErrors().length > 0) {
                subscription.editSubscriptionErrors.showAllMessages(true);
            }
            else {
                if (that.savingSubscription) { return; }
                that.savingSubscription = true;
                try {
                    await that.captureSubscriptionState(subscription);
                } catch (error) {
                    console.log(error);
                    that.savingSubscription = false;
                    return;
                }
                let serializedUsers = subscription.addedUsers().map(user => user.UserID).join(",");
                let serializedRoles = subscription.addedRoles().map(role => role.RoleID).join(",");
                let serializedReportPages = subscription.addedPages().map(page => page.name).join(",");
                let params = {
                    Id: subscription.id(),
                    ReportId: subscription.reportId(),
                    GroupId: subscription.groupId(),
                    ModuleId: subscription.moduleId(),
                    PortalId: subscription.portalId(),
                    Name: subscription.name(),
                    StartDate: subscription.startDate(),
                    EndDate: subscription.endDate(),
                    RepeatPeriod: subscription.repeatPeriod(),
                WeeklyDays: subscription.weeklyDays().join(','),
                MonthlyDays: subscription.monthlyDays(),
                LastDayOfMonth: subscription.monthlyMode() === 'last',
                    RepeatTime: subscription.repeatTime(),
                    TimeZone: subscription.timeZone(),
                    EmailSubject: subscription.emailSubject(),
                    Message: subscription.message(),
                    ReportPages: serializedReportPages,
                    Enabled: subscription.enabled(),
                    Users: serializedUsers,
                    Roles: serializedRoles,
                    IncludeMyChanges: subscription.includeMyChanges(),
                    MyChangesState: subscription.myChangesState(),
                }; 
                Common.Call("POST", "EditSubscription", that.subscriptionsService, params,
                    function (data) {
                        if (data.Success) {
                            that.createSubscriptionList();
                            that.cancelEditing(subscription);
                            subscription.editing(false);
                            subscription.editSubscriptionErrors.showAllMessages(false);
                        }
                    },
                    function (error) {
                        console.log(error);
                    },
                    function () {
                        that.savingSubscription = false;
                    });
            }
        };

        this.runNowStatus = ko.observable(''); // '', 'running', 'success', 'error'
        this.runNowElapsed = ko.observable(0);
        this.runNowTimer = null;
        this.runNowPoll = null;

        this.runNowElapsedText = ko.computed(function () {
            var total = that.runNowElapsed();
            var minutes = Math.floor(total / 60);
            var seconds = total % 60;
            return (minutes < 10 ? '0' + minutes : minutes) + ':' + (seconds < 10 ? '0' + seconds : seconds);
        });

        this.stopRunNow = function () {
            if (that.runNowTimer) { clearInterval(that.runNowTimer); that.runNowTimer = null; }
            if (that.runNowPoll) { clearInterval(that.runNowPoll); that.runNowPoll = null; }
            $('#btnRunSubscriptionNow').removeClass('disabled');
        };

        this.pollRunNowStatus = function (jobId) {
            that.runNowPoll = setInterval(function () {
                Common.Call("GET", "GetRunSubscriptionStatus", that.subscriptionsService, { jobId: jobId },
                    function (data) {
                        if (data.Status === 'Running') {
                            return;
                        }
                        that.stopRunNow();
                        that.runNowStatus(data.Status === 'Success' ? 'success' : 'error');
                    },
                    function (error) {
                        console.log(error);
                        that.stopRunNow();
                        that.runNowStatus('error');
                    },
                    function () {
                    });
            }, 3000); 
        };

        this.runSubscriptionNow = async function (subscription) {

            if (subscription.editSubscriptionErrors().length > 0) {
                subscription.editSubscriptionErrors.showAllMessages(true);
                return;
            }

            var btn = $('#btnRunSubscriptionNow');
            if (btn.hasClass('disabled')) {
                return;
            }

            btn.addClass('disabled');
            try {
                await that.captureSubscriptionState(subscription);
            } catch (error) {
                console.log(error);
                btn.removeClass('disabled');
                return;
            }

            let serializedUsers = subscription.addedUsers().map(user => user.UserID).join(",");
            let serializedRoles = subscription.addedRoles().map(role => role.RoleID).join(",");
            let serializedReportPages = subscription.addedPages().map(page => page.name).join(",");
            let params = {
                Id: subscription.id(),
                ReportId: subscription.reportId(),
                GroupId: subscription.groupId(),
                ModuleId: subscription.moduleId(),
                PortalId: subscription.portalId(),
                Name: subscription.name(),
                StartDate: subscription.startDate(),
                EndDate: subscription.endDate(),
                RepeatPeriod: subscription.repeatPeriod(),
                    WeeklyDays: subscription.weeklyDays().join(','),
                    MonthlyDays: subscription.monthlyDays(),
                    LastDayOfMonth: subscription.monthlyMode() === 'last',
                RepeatTime: subscription.repeatTime(),
                TimeZone: subscription.timeZone(),
                EmailSubject: subscription.emailSubject(),
                Message: subscription.message(),
                ReportPages: serializedReportPages,
                Enabled: subscription.enabled(),
                Users: serializedUsers,
                Roles: serializedRoles,
                IncludeMyChanges: subscription.includeMyChanges(),
                MyChangesState: subscription.myChangesState(),
            };

            that.runNowStatus('running');
            that.runNowElapsed(0);
            if (that.runNowTimer) { clearInterval(that.runNowTimer); }
            that.runNowTimer = setInterval(function () {
                that.runNowElapsed(that.runNowElapsed() + 1);
            }, 1000);

            Common.Call("POST", "RunSubscriptionNow", that.subscriptionsService, params,
                function (data) {
                    if (data.Success && data.JobId) {
                        that.pollRunNowStatus(data.JobId);
                    }
                    else {
                        that.stopRunNow();
                        that.runNowStatus('error');
                    }
                },
                function (error) {
                    console.log(error);
                    that.stopRunNow();
                    that.runNowStatus('error');
                },
                function () {
                });
        };

        this.getParameterByName = function (name, url) {
            if (!url) url = window.location.href;
            name = name.replace(/[\[\]]/g, '\\$&');
            var regex = new RegExp('[?&]' + name + '(=([^&#]*)|&|#|$)'),
                results = regex.exec(url);
            if (!results) return null;
            if (!results[2]) return '';
            return decodeURIComponent(results[2].replace(/\+/g, ' '));
        }

        this.pbirefresh = function () {
            that.report.refresh();
        }
        this.pbifullscreen = function () {
            that.report.fullscreen();
        }

        this.pbipages = async function () {
            const pages = await that.report.getPages();
            return pages;
        }

        this.pbiedit =  async function () {
            await that.report.switchMode("edit");
            const newSettings = {
                panes: {
                    filters: {
                        visible: true
                    },
                    pageNavigation: {
                        visible: true
                    },
                    visualizations: {
                        visible: !context.HideVisualizationData
                    },
                    fields: {
                        visible: !context.HideVisualizationData
                    },
                }
            };
            await that.report.updateSettings(newSettings);
        };

        this.pbidownload = async function () {
            var options = {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'TabId': that.exportsService.framework.getTabId(),
                    'ModuleId': that.exportsService.framework.getModuleId()
                }
            }

            var afValue = that.exportsService.framework.getAntiForgeryValue();
            if (afValue) {
                const additionalHeaders = {
                    'RequestVerificationToken': afValue,
                };
                options.headers = {
                    ...options.headers,
                    ...additionalHeaders
                }
            }

            fetch(that.exportsService.baseUrl + '/' + that.exportsService.controller + '/Download?sid=' + context.WorkspaceId + '&rid=' + context.Id, options)
                .then(response => {
                    if (!response.ok) {
                        throw new Error('Error downloading the file');
                    }
                    // Obtener el nombre del fichero desde el encabezado Content-Disposition
                    const disposition = response.headers.get('Content-Disposition');
                    let filename = 'downloaded_file';
                    if (disposition && disposition.indexOf('filename=') !== -1) {
                        const filenameRegex = /filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/;
                        const matches = filenameRegex.exec(disposition);
                        if (matches != null && matches[1]) {
                            filename = matches[1].replace(/['"]/g, '');
                        }
                    }
                    return response.blob().then(blob => ({ blob, filename }));
                })
                .then(({ blob, filename }) => {
                    // Crear una URL temporal para el blob
                    const url = window.URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.style.display = 'none';
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    // Limpiar
                    window.URL.revokeObjectURL(url);
                    a.remove();
                })
                .catch(error => {
                    console.error('Error downloading the file:', error);
                    alert('There was an error downloading the file.');
                });
        };
        this.showQueue = async function () {
            $(".powerbiContentView .mnuQueue").css("left", $(".powerbiContentView .exportQueue").position().left);
            $(".powerbiContentView .mnuQueue").css("top", $(".powerbiContentView .exportQueue").height() + 1);
            $(".powerbiContentView .mnuQueue").toggle();
        };
        this.cancelAllExports = async function () {
            // Cancel all exports
            for (var i = 0; i < that.exportsQueue().length; i++) {
                var item = that.exportsQueue()[i];
                if (item.interval) {
                    clearInterval(item.interval);
                    item.interval = null;

                }
            }                        
            that.exportsQueue.removeAll();
            that.exportsQueue.valueHasMutated();
            $(".powerbiContentView .mnuQueue").toggle();
        };
        this.pbiexport = async function () {
            $(".powerbiContentView .mnuexport").css("left", $(".powerbiContentView .export").position().left);
            $(".powerbiContentView .mnuexport").css("top", $(".powerbiContentView .export").height() + 1);
            $(".powerbiContentView .mnuexport").toggle();
        };
        this.pbiexportExcel = async function () {
            $(".powerbiContentView .mnuexport").hide();            
            that.exportToFile('xlsx');
        };
        this.pbiexportPowerpoint = async function () {            
            $(".powerbiContentView .mnuexport").hide();
            that.exportToFile('pptx');
        };
        this.pbiexportPDF = async function () {            
            $(".powerbiContentView .mnuexport").hide();
            that.exportToFile('pdf');
        };
        this.exportField = function (data, name) {
            return data[name] !== undefined ? data[name] : data[name.charAt(0).toUpperCase() + name.slice(1)];
        };
        this.exportStatusValue = function (value) {
            return typeof value === 'number'
                ? ['Undefined', 'NotStarted', 'Running', 'Succeeded', 'Failed'][value]
                : value;
        };
        this.exportsQueue = ko.observableArray([]);
        this.exportsQueueStatus = ko.computed(function () {
            var status = "succeeded";
            that.exportsQueue().forEach(item => {
                if (item.status() == "Failed") {
                    status = "failed";
                }
                else if (item.status() == "NotStarted" || item.status() == "Undefined" || item.status() == "Running" ) {
                    status = "exporting";
                }
            });
            return status;
        });
        this.exportsQueue.subscribe(function () {
            that.exportsQueue().forEach(item => {
                if (!item.interval && item.id() && item.status() !== 'Succeeded' && item.status() !== 'Failed') {
                    item.interval = setInterval(() => {
                        var options = {
                            method: 'GET',
                            headers: {
                                'Content-Type': 'application/octet-stream',
                                'TabId': that.exportsService.framework.getTabId(),
                                'ModuleId': that.exportsService.framework.getModuleId()
                            }
                        }

                        var afValue = that.exportsService.framework.getAntiForgeryValue();
                        if (afValue) {
                            const additionalHeaders = {
                                'RequestVerificationToken': afValue,
                            };
                            options.headers = {
                                ...options.headers,
                                ...additionalHeaders
                            }
                        }
                        let params = {
                            sid: context.WorkspaceId,
                            rid: context.Id,
                            exportId: item.id()
                        }
                        Common.CallWithOptions("GET", "ExportStatus", that.exportsService, params, options,
                            function (data) {
                                if (data) {
                                    item.percentComplete(that.exportField(data, 'percentComplete'));
                                    item.status(that.exportStatusValue(that.exportField(data, 'status')));
                                    item.lastActionDateTime(that.exportField(data, 'lastActionDateTime'));
                                    item.resourceLocation(that.exportField(data, 'resourceLocation'));
                                    item.resourceFileExtension(that.exportField(data, 'resourceFileExtension') || item.resourceFileExtension());
                                    item.expirationTime(that.exportField(data, 'expirationTime'));
                                    if (item.status() === 'Succeeded' || item.status() === 'Failed') {
                                        clearInterval(item.interval);
                                        item.interval = null;
                                        if (item.status() === 'Succeeded') {
                                            that.downloadExportedFile(item);
                                        }
                                    }
                                    that.exportsQueue.valueHasMutated();
                                }
                                else {
                                    clearInterval(item.interval);
                                    item.interval = null;
                                    item.status('Failed');
                                }
                            },
                            function (error) {
                                console.log(error);
                                clearInterval(item.interval);
                                item.interval = null;
                                item.status('Failed');
                            },
                            function () {
                            }
                        );
                    }, 5000);
                }
            });
        });

        this.downloadExportedFile = function (item) {
            var options = {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'TabId': that.exportsService.framework.getTabId(),
                    'ModuleId': that.exportsService.framework.getModuleId()
                }
            }

            var afValue = that.exportsService.framework.getAntiForgeryValue();
            if (afValue) {
                const additionalHeaders = {
                    'RequestVerificationToken': afValue,
                };
                options.headers = {
                    ...options.headers,
                    ...additionalHeaders
                }
            }

            fetch(that.exportsService.baseUrl + '/' + that.exportsService.controller + '/GetExportedFile?sid=' + context.WorkspaceId + '&rid=' + context.Id + '&exportid=' + encodeURIComponent(item.id()) + '&resourceFileExtension=' + encodeURIComponent(item.resourceFileExtension()), options)
                .then(response => {
                    if (!response.ok) {
                        throw new Error('Error downloading the file');
                    }
                    // Obtener el nombre del fichero desde el encabezado Content-Disposition
                    const disposition = response.headers.get('Content-Disposition');
                    let filename = 'downloaded_file';
                    if (disposition && disposition.indexOf('filename=') !== -1) {
                        const filenameRegex = /filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/;
                        const matches = filenameRegex.exec(disposition);
                        if (matches != null && matches[1]) {
                            filename = matches[1].replace(/['"]/g, '');
                        }
                    }
                    return response.blob().then(blob => ({ blob, filename }));
                })
                .then(({ blob, filename }) => {
                    // Crear una URL temporal para el blob
                    const url = window.URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.style.display = 'none';
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    // Limpiar
                    window.URL.revokeObjectURL(url);
                    a.remove();
                })
                .catch(error => {
                    console.error('Error downloading the file:', error);
                    item.status('Failed');
                    alert('There was an error downloading the file.');
                });

        }

        this.exportToFile = async function (format) {
            try {
                await that.flushReportState();
            } catch (error) {
                console.log(error);
                alert("There was an error exporting the file.");
                return;
            }
            var options = {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'TabId': that.exportsService.framework.getTabId(),
                    'ModuleId': that.exportsService.framework.getModuleId()
                }
            }

            var afValue = that.exportsService.framework.getAntiForgeryValue();
            if (afValue) {
                const additionalHeaders = {
                    'RequestVerificationToken': afValue,
                };
                options.headers = {
                    ...options.headers,
                    ...additionalHeaders
                }
            }
            let params = {
                sid: context.WorkspaceId,
                rid: context.Id,
                format: format
            }

            Common.CallWithOptions("GET", "Export", that.exportsService, params, options,
                function (data) {
                    if (data && that.exportField(data, 'id')) {
                        var item = new ExportItemModel(
                            that.exportField(data, 'id'),
                            that.exportField(data, 'createdDateTime'),
                            that.exportField(data, 'lastActionDateTime'),
                            that.exportField(data, 'reportId'),
                            that.exportField(data, 'reportName'),
                            that.exportStatusValue(that.exportField(data, 'status')),
                            that.exportField(data, 'percentComplete'),
                            that.exportField(data, 'resourceLocation'),
                            that.exportField(data, 'resourceFileExtension') || format,
                            that.exportField(data, 'expirationTime')
                        );
                        that.exportsQueue.push(item);
                        if (item.status() === 'Succeeded') {
                            that.downloadExportedFile(item);
                        }
                    }
                    else {
                        alert("There was an error exporting the file.");
                    }
                },
                function (error) {
                    console.log(error);
                },
                function () {
                }
            );
        }


        this.pbireload = async function () {
            if (that.isDashboard) {
                that.report.reload();
                return;
            }
            if (that.resettingReportState) { return; }

            that.resettingReportState = true;
            clearTimeout(that.reportStateTimer);
            that.reportStateDirty = false;
            try {
                await that.reportStateSavePromise.catch(function (error) { console.log(error); });
                clearTimeout(that.reportStateTimer);
                that.reportStateDirty = false;
                that.reportStateReady = false;
                that.reportStateRestored = false;
                that.defaultBookmarkApplied = true;
                delete that.config.bookmark;

                powerbi.reset(that.reportContainer);
                that.report = powerbi.embed(that.reportContainer, that.config);
                that.registerTelemetryEvents();
                that.registerReportStateEvents();
                if (!that.rememberReportState) { that.resettingReportState = false; }
            } catch (error) {
                that.resettingReportState = false;
                that.reportStateReady = true;
                console.log(error);
            }
        }

        this.pbiprint = function () {
            that.report.print();
        }

        this.openNav = function () {
            $("#mySidenav_" + context.ModuleId).css("width", "250px");
        }

        this.closeNav = function () {
            $("#mySidenav_" + context.ModuleId).css("width", "0");
            that.selectedBookmark(null);
        }

        window.onresize = function () {
            that.isMobile = window.innerWidth < 425 || window.innerHeight < 425;

            isLandscape = window.innerWidth > window.innerHeight;
            if (!that.isMobile && isLandscape) {
                var h = that.defaultHeight !== '' ? that.defaultHeight : window.innerHeight - 50 - 20 - 39 - 20 - 10;

                $('#embedContainer_' + context.ModuleId).css("height", h + "px");
            }
        }

        window.onmessage = function (m) {
            if (m && m.isTrusted
                && m.origin === "https://app.powerbi.com"
                && m.type === "message"
                && m.data.body) {
                switch (m.data.body.event) {
                    case "tileClicked":
                        var reportId = that.getParameterByName("reportId", m.data.body.reportEmbedUrl);
                        if (reportId && reportId !== "")
                            window.location = context.ReportsPage + '?reportId=' + reportId;
                        break;
                    default: break;
                }
            }
        }

        this.timesZones = ko.observableArray([]);

        context.TimeZones.forEach(function (timeZone) {
            that.timesZones.push({
                Id: timeZone.Id,
                DisplayName: timeZone.DisplayName
            });
        });

        this.Init = function () {
            if (!that.isDashboard) {
                that.createBookmarksList();
            }
        };
    };

    ko.validation.init({ insertMessages: false, decorateElement: false, registerExtenders: true });

    // Initialize
    for (var i = 0; i < contexts.length; i++) {
        if (contexts[i].Token) {
            var viewmodel = new app.View(contexts[i]);
            viewmodel.Init();
            ko.applyBindings(viewmodel, $(`#powerbiContentView_` + contexts[i].ModuleId)[0]);
        }
    }
});