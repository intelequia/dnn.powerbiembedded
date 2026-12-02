using DotNetNuke.Entities.Users;
using DotNetNuke.Instrumentation;
using DotNetNuke.PowerBI.Data;
using DotNetNuke.PowerBI.Data.Bookmarks;
using DotNetNuke.PowerBI.Data.Bookmarks.Models;
using DotNetNuke.PowerBI.Data.Models;
using DotNetNuke.PowerBI.Data.SharedSettings;
using DotNetNuke.PowerBI.Data.Subscriptions;
using DotNetNuke.PowerBI.Data.Subscriptions.Models;
using DotNetNuke.PowerBI.Models;
using DotNetNuke.Security;
using DotNetNuke.Security.Roles;
using DotNetNuke.Web.Api;
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Threading.Tasks;
using System.Web.Hosting;
using System.Web.Http;
using System.Web.Script.Serialization;
using Subscription = DotNetNuke.PowerBI.Data.Subscriptions.Models.Subscription;

namespace DotNetNuke.PowerBI.Services
{
    [SupportedModules("DotNetNuke.PowerBI.ContentView")]
    [DnnModuleAuthorize(AccessLevel = SecurityAccessLevel.View)]
    public class SubscriptionController : DnnApiController
    {
        public class SubscriptionViewModel
        {
            public int Id { get; set; }
            public int PortalId { get; set; }
            public int UserId { get; set; }
            public string ReportId { get; set; }
            public string GroupId { get; set; }
            public int ModuleId { get; set; }
            public string Name { get; set; }
            public DateTime StartDate { get; set; }
            public DateTime EndDate { get; set; }
            public string RepeatPeriod { get; set; }
            public string WeeklyDays { get; set; }
            public string MonthlyDays { get; set; }
            public bool LastDayOfMonth { get; set; }
            public TimeSpan RepeatTime { get; set; }
            public string TimeZone { get; set; }
            public string EmailSubject { get; set; }
            public string Message { get; set; }
            public string ReportPages { get; set; }
            public bool Enabled { get; set; }
            public bool IncludeMyChanges { get; set; }
            public string MyChangesState { get; set; }
            public string Users { get; set; }
            public string Roles { get; set; }

        }

        public class UserViewModel
        {
            public int UserID { get; set; }
            public string DisplayName { get; set; }
            public string Email { get; set; }
        }

        public class RoleViewModel
        {
            public int RoleID { get; set; }
            public string RoleName { get; set; }
        }

        [HttpGet]
        public HttpResponseMessage GetSubscriptions(string workspaceId, string reportId)
        {
            try
            {
                CheckWorkspaceAndReport(ref workspaceId, ref reportId);
                string comparison = WorkspaceOrReport(workspaceId, reportId);
                if (!UserHasPermission(comparison))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new { Success = false });
                }

                var currentUser = UserController.Instance.GetCurrentUserInfo();
                var portalId = PortalSettings.PortalId;
                var subscriptions = SubscriptionsRepository.Instance.GetSubscriptionsByReportId(reportId, portalId)
                    .Where(subscription => subscription.GroupId == workspaceId &&
                        (UserCanManageAllSubscriptions(currentUser) || subscription.CreatedBy == currentUser.UserID))
                    .ToList();
                foreach (var subscription in subscriptions)
                {
                    subscription.OwnerDisplayName = UserController.Instance.GetUserById(portalId, subscription.CreatedBy)?.DisplayName;
                    var subscriptionSubscribers = SubscriptionsSubscribersRepository.Instance.GetSubscribersBySubscription(subscription.Id);
                    var users = new List<UserViewModel>();
                    var roles = new List<RoleViewModel>();
                    foreach (var subscriptionSubscriber in subscriptionSubscribers)
                    {
                        if (subscriptionSubscriber.UserId.HasValue)
                        {
                            var user = UserController.Instance.GetUserById(portalId, subscriptionSubscriber.UserId.Value);
                            if (user != null)
                            {
                                users.Add(new UserViewModel { UserID = user.UserID, DisplayName = user.DisplayName, Email = user.Email });
                            }
                        }
                        else if (subscriptionSubscriber.RoleId.HasValue)
                        {
                            var role = RoleController.Instance.GetRoleById(portalId, subscriptionSubscriber.RoleId.Value);
                            if (role != null)
                            {
                                roles.Add(new RoleViewModel { RoleID = role.RoleID, RoleName = role.RoleName });
                            }
                        }
                    }
                    var serializer = new JavaScriptSerializer();
                    var usersArray = serializer.Serialize(users);
                    var rolesArray = serializer.Serialize(roles);
                    subscription.Users = usersArray;
                    subscription.Roles = rolesArray;

                    var myChangesBookmark = BookmarksRepository.Instance.GetBookmarkBySubscription(portalId, subscription.Id);
                    if (myChangesBookmark != null)
                    {
                        subscription.MyChangesState = myChangesBookmark.State;
                        subscription.MyChangesUpdatedOn = myChangesBookmark.CreatedOn;
                    }
                }
                if (subscriptions != null && subscriptions.Any())
                {
                    return Request.CreateResponse(HttpStatusCode.OK, new { Success = true, Data = subscriptions });
                }

                return Request.CreateResponse(HttpStatusCode.OK, new { Success = false });
            }
            catch (Exception e)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new { Success = false, Error = e });
            }
        }

        [HttpPost]
        private HttpResponseMessage AddSubscription(SubscriptionViewModel subscriptionViewModel)
        {
            try
            {
                if (!Components.SubscriptionProcessor.IsValidSchedule(subscriptionViewModel.RepeatPeriod, subscriptionViewModel.WeeklyDays, subscriptionViewModel.MonthlyDays, subscriptionViewModel.LastDayOfMonth))
                {
                    return Request.CreateResponse(HttpStatusCode.BadRequest, new { Success = false, Error = "InvalidSchedule" });
                }
                if (subscriptionViewModel.IncludeMyChanges && string.IsNullOrEmpty(subscriptionViewModel.MyChangesState))
                {
                    return Request.CreateResponse(HttpStatusCode.BadRequest, new { Success = false, Error = "MissingMyChangesState" });
                }
                int portalId = ActiveModule.PortalID;
                bool hasInheritPermissions = SharedSettingsRepository.Instance.GetSettingsByGroupId(subscriptionViewModel.GroupId, portalId).InheritPermissions;
                string comparison = hasInheritPermissions ? subscriptionViewModel.GroupId : subscriptionViewModel.ReportId;
                var serializer = new JavaScriptSerializer();
                Subscription subscription = new Subscription
                {
                    PortalId = portalId,
                    ReportId = subscriptionViewModel.ReportId,
                    GroupId = subscriptionViewModel.GroupId,
                    ModuleId = subscriptionViewModel.ModuleId,
                    Name = subscriptionViewModel.Name,
                    StartDate = subscriptionViewModel.StartDate,
                    EndDate = subscriptionViewModel.EndDate,
                    RepeatPeriod = subscriptionViewModel.RepeatPeriod,
                    WeeklyDays = subscriptionViewModel.WeeklyDays,
                    MonthlyDays = subscriptionViewModel.MonthlyDays,
                    LastDayOfMonth = subscriptionViewModel.LastDayOfMonth,
                    RepeatTime = subscriptionViewModel.RepeatTime,
                    TimeZone = subscriptionViewModel.TimeZone,
                    EmailSubject = subscriptionViewModel.EmailSubject,
                    Message = subscriptionViewModel.Message,
                    ReportPages = subscriptionViewModel.ReportPages,
                    Enabled = subscriptionViewModel.Enabled,
                    IncludeMyChanges = subscriptionViewModel.IncludeMyChanges
                };
                int subscriptionId = SubscriptionsRepository.Instance.AddSubscription(subscription);
                if (subscriptionId >= 0)
                {
                    SaveMyChangesBookmark(portalId, subscriptionId, subscriptionViewModel.ReportId, subscriptionViewModel.MyChangesState);
                }
                var usersArray = subscriptionViewModel.Users.Split(',');
                var rolesArray = subscriptionViewModel.Roles.Split(',');
                if (subscriptionId >= 0)
                {
                    if (usersArray.Length > 0)
                    {
                        foreach (string user in usersArray)
                        {
                            if (int.TryParse(user, out int userId) && SubscriberUserHasPermission(comparison, portalId, userId))
                            {
                                SubscriptionsSubscribersRepository.Instance.AddSubscriptionSubscriber(new SubscriptionSubscriber
                                {
                                    SubscriptionId = subscriptionId,
                                    UserId = userId
                                });
                            }

                        }
                    }
                    if (rolesArray.Length > 0)
                    {
                        foreach (string role in rolesArray)
                        {
                            if (int.TryParse(role, out int roleId) && SubscriberRoleHasPermission(comparison, portalId, roleId))
                            {
                                SubscriptionsSubscribersRepository.Instance.AddSubscriptionSubscriber(new SubscriptionSubscriber
                                {
                                    SubscriptionId = subscriptionId,
                                    RoleId = roleId,
                                });
                            }
                        }
                    }

                    return Request.CreateResponse(HttpStatusCode.OK, new
                    {
                        Success = true,
                    });
                }
                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    Success = false,
                });
            }
            catch (Exception e)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new
                {
                    Success = false,
                    Error = e
                });
            }
        }


        [HttpPost]
        public HttpResponseMessage EditSubscription(SubscriptionViewModel subscriptionViewModel)
        {
            try
            {
                if (!Components.SubscriptionProcessor.IsValidSchedule(subscriptionViewModel.RepeatPeriod, subscriptionViewModel.WeeklyDays, subscriptionViewModel.MonthlyDays, subscriptionViewModel.LastDayOfMonth))
                {
                    return Request.CreateResponse(HttpStatusCode.BadRequest, new { Success = false, Error = "InvalidSchedule" });
                }
                int portalId = ActiveModule.PortalID;
                bool hasInheritPermissions = SharedSettingsRepository.Instance.GetSettingsByGroupId(subscriptionViewModel.GroupId, portalId).InheritPermissions;
                string comparison = hasInheritPermissions ? subscriptionViewModel.GroupId : subscriptionViewModel.ReportId;
                if (!UserHasPermission(comparison))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new
                    {
                        Success = false,
                    });
                }
                var serializer = new JavaScriptSerializer();
                if (subscriptionViewModel.Id == -1)
                {
                    return AddSubscription(subscriptionViewModel);
                }
                Subscription subscription = SubscriptionsRepository.Instance.GetSubscriptionById(subscriptionViewModel.Id);
                if (!UserCanManageSubscription(subscription, subscriptionViewModel))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new { Success = false });
                }
                if (subscriptionViewModel.IncludeMyChanges && string.IsNullOrEmpty(subscriptionViewModel.MyChangesState) &&
                    BookmarksRepository.Instance.GetBookmarkBySubscription(portalId, subscription.Id) == null)
                {
                    return Request.CreateResponse(HttpStatusCode.BadRequest, new { Success = false, Error = "MissingMyChangesState" });
                }
                subscription.Name = subscriptionViewModel.Name;
                subscription.StartDate = subscriptionViewModel.StartDate;
                subscription.EndDate = subscriptionViewModel.EndDate;
                subscription.RepeatPeriod = subscriptionViewModel.RepeatPeriod;
                subscription.WeeklyDays = subscriptionViewModel.WeeklyDays;
                subscription.MonthlyDays = subscriptionViewModel.MonthlyDays;
                subscription.LastDayOfMonth = subscriptionViewModel.LastDayOfMonth;
                subscription.RepeatTime = subscriptionViewModel.RepeatTime;
                subscription.TimeZone = subscriptionViewModel.TimeZone;
                subscription.EmailSubject = subscriptionViewModel.EmailSubject;
                subscription.Message = subscriptionViewModel.Message;
                subscription.ReportPages = subscriptionViewModel.ReportPages;
                subscription.Enabled = subscriptionViewModel.Enabled;
                subscription.IncludeMyChanges = subscriptionViewModel.IncludeMyChanges;
                bool success = SubscriptionsRepository.Instance.EditSubscription(subscription);
                SaveMyChangesBookmark(portalId, subscription.Id, subscription.ReportId, subscriptionViewModel.MyChangesState);

                var usersArray = subscriptionViewModel.Users.Split(',');
                var rolesArray = subscriptionViewModel.Roles.Split(',');
                List<SubscriptionSubscriber> subscriptionSubscribers = SubscriptionsSubscribersRepository.Instance.GetSubscribersBySubscription(subscription.Id);
                foreach (SubscriptionSubscriber subscriptionSubscriber in subscriptionSubscribers)
                {
                    SubscriptionsSubscribersRepository.Instance.DeleteSubscriptionSubscriber(subscriptionSubscriber.Id);
                }
                if (usersArray.Length > 0)
                {
                    foreach (string user in usersArray)
                    {
                        if (int.TryParse(user, out int userId) && SubscriberUserHasPermission(comparison, portalId, userId))
                        {
                            SubscriptionsSubscribersRepository.Instance.AddSubscriptionSubscriber(new SubscriptionSubscriber
                            {
                                SubscriptionId = subscription.Id,
                                UserId = int.Parse(user),

                            });
                        }
                    }
                }
                if (rolesArray.Length > 0)
                {

                    foreach (string role in rolesArray)
                    {
                        if (int.TryParse(role, out int roleId) && SubscriberRoleHasPermission(comparison, portalId, roleId))
                        {
                            SubscriptionsSubscribersRepository.Instance.AddSubscriptionSubscriber(new SubscriptionSubscriber
                            {
                                SubscriptionId = subscription.Id,
                                RoleId = int.Parse(role)
                            });
                        }
                    }
                }

                if (success)
                {
                    return Request.CreateResponse(HttpStatusCode.OK, new
                    {
                        Success = true,
                    });
                }
                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    Success = false,
                });

            }
            catch (Exception e)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new
                {
                    Success = false,
                    Error = e
                });
            }
        }

        private static readonly ILog Logger = LoggerSource.Instance.GetLogger(typeof(SubscriptionController));

        private static readonly ConcurrentDictionary<string, RunNowJob> RunNowJobs = new ConcurrentDictionary<string, RunNowJob>();

        private class RunNowJob
        {
            public int PortalId { get; set; }
            public int UserId { get; set; }
            public string Status { get; set; }
            public string Error { get; set; }
            public DateTime StartedOn { get; set; }
        }

        [HttpPost]
        public HttpResponseMessage RunSubscriptionNow(SubscriptionViewModel subscriptionViewModel)
        {
            try
            {
                int portalId = ActiveModule.PortalID;
                if (subscriptionViewModel.Id != -1 &&
                    !UserCanManageSubscription(SubscriptionsRepository.Instance.GetSubscriptionById(subscriptionViewModel.Id), subscriptionViewModel))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new { Success = false });
                }
                var settings = SharedSettingsRepository.Instance.GetSettingsByGroupId(subscriptionViewModel.GroupId, portalId);
                string comparison = settings.InheritPermissions ? subscriptionViewModel.GroupId : subscriptionViewModel.ReportId;
                if (!UserHasPermission(comparison))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new
                    {
                        Success = false,
                    });
                }

                // Build a transient subscription from the current form state so it can be tested
                // immediately, without waiting for the scheduled task and without persisting changes.
                var subscription = new Subscription
                {
                    Id = subscriptionViewModel.Id,
                    PortalId = portalId,
                    ReportId = subscriptionViewModel.ReportId,
                    GroupId = subscriptionViewModel.GroupId,
                    ModuleId = subscriptionViewModel.ModuleId,
                    Name = subscriptionViewModel.Name,
                    StartDate = subscriptionViewModel.StartDate,
                    EndDate = subscriptionViewModel.EndDate,
                    RepeatPeriod = subscriptionViewModel.RepeatPeriod,
                    WeeklyDays = subscriptionViewModel.WeeklyDays,
                    MonthlyDays = subscriptionViewModel.MonthlyDays,
                    LastDayOfMonth = subscriptionViewModel.LastDayOfMonth,
                    RepeatTime = subscriptionViewModel.RepeatTime,
                    TimeZone = subscriptionViewModel.TimeZone,
                    EmailSubject = subscriptionViewModel.EmailSubject,
                    Message = subscriptionViewModel.Message,
                    ReportPages = subscriptionViewModel.ReportPages,
                    Enabled = subscriptionViewModel.Enabled,
                    IncludeMyChanges = subscriptionViewModel.IncludeMyChanges,
                    MyChangesState = subscriptionViewModel.MyChangesState
                };

                var subscribers = new List<SubscriptionSubscriber>();
                if (!string.IsNullOrEmpty(subscriptionViewModel.Users))
                {
                    foreach (string user in subscriptionViewModel.Users.Split(','))
                    {
                        if (int.TryParse(user, out int userId) && SubscriberUserHasPermission(comparison, portalId, userId))
                        {
                            subscribers.Add(new SubscriptionSubscriber { SubscriptionId = subscription.Id, UserId = userId });
                        }
                    }
                }
                if (!string.IsNullOrEmpty(subscriptionViewModel.Roles))
                {
                    foreach (string role in subscriptionViewModel.Roles.Split(','))
                    {
                        if (int.TryParse(role, out int roleId) && SubscriberRoleHasPermission(comparison, portalId, roleId))
                        {
                            subscribers.Add(new SubscriptionSubscriber { SubscriptionId = subscription.Id, RoleId = roleId });
                        }
                    }
                }

                if (!subscribers.Any())
                {
                    return Request.CreateResponse(HttpStatusCode.OK, new
                    {
                        Success = false,
                        Error = "NoSubscribers",
                    });
                }

                var jobId = Guid.NewGuid().ToString("N");
                var job = new RunNowJob
                {
                    PortalId = portalId,
                    UserId = UserController.Instance.GetCurrentUserInfo().UserID,
                    Status = "Running",
                    StartedOn = DateTime.UtcNow
                };
                RunNowJobs[jobId] = job;

                // Capture the current request context so it can be restored on the background
                // thread. Custom RLS extensions (IRlsCustomExtension.GetRlsValue) read values from
                // HttpContext.Current (e.g. auth cookies); the background work item otherwise runs
                // without an HttpContext.
                var httpContext = System.Web.HttpContext.Current;

                // Run the export and email send in the background so the HTTP request returns
                // immediately. The operation can take several minutes and the Azure load balancer
                // drops idle requests after ~4 minutes. The client polls GetRunSubscriptionStatus
                // to show progress and the final result.
                HostingEnvironment.QueueBackgroundWorkItem(async cancellationToken =>
                {
                    try
                    {
                        System.Web.HttpContext.Current = httpContext;
                        var common = new Components.Common();
                        var tokenProvider = new Components.SubscriptionTokenProvider(common, settings);
                        var processor = new Components.SubscriptionProcessor(common);
                        await processor.ProcessSubscriptionAsync(settings, tokenProvider, subscription, force: true, subscribers: subscribers);
                        job.Status = "Success";
                    }
                    catch (Exception ex)
                    {
                        job.Status = "Error";
                        job.Error = ex.InnerException != null ? $"{ex.Message} -> {ex.InnerException.Message}" : ex.Message;
                        Logger.Error($"Error running subscription '{subscription.Name}' on demand", ex);
                    }
                });

                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    Success = true,
                    JobId = jobId,
                });
            }
            catch (Exception e)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new
                {
                    Success = false,
                    Error = e.Message,
                });
            }
        }

        [HttpGet]
        public HttpResponseMessage GetRunSubscriptionStatus(string jobId)
        {
            if (!string.IsNullOrEmpty(jobId) && RunNowJobs.TryGetValue(jobId, out var job))
            {
                var currentUser = UserController.Instance.GetCurrentUserInfo();
                if (job.PortalId != ActiveModule.PortalID ||
                    (!UserCanManageAllSubscriptions(currentUser) && job.UserId != currentUser.UserID))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new { Success = false });
                }
                // Drop the job once a terminal state has been read to avoid leaking memory.
                if (job.Status != "Running")
                {
                    RunNowJobs.TryRemove(jobId, out _);
                }

                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    job.Status,
                    job.Error,
                });
            }

            return Request.CreateResponse(HttpStatusCode.OK, new
            {
                Status = "NotFound",
            });
        }

        [HttpPost]
        public HttpResponseMessage DeleteSubscription(SubscriptionViewModel subscriptionViewModel)
        {
            try
            {
                var subscription = SubscriptionsRepository.Instance.GetSubscriptionById(subscriptionViewModel.Id);
                if (!UserCanManageSubscription(subscription, subscriptionViewModel))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new { Success = false });
                }
                int portalId = ActiveModule.PortalID;
                bool hasInheritPermissions = SharedSettingsRepository.Instance.GetSettingsByGroupId(subscriptionViewModel.GroupId, portalId).InheritPermissions;
                string comparison = hasInheritPermissions ? subscriptionViewModel.GroupId : subscriptionViewModel.ReportId;

                if (!UserHasPermission(comparison))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new
                    {
                        Success = false,
                    });
                }
                bool success = SubscriptionsRepository.Instance.DeleteSubscription(subscriptionViewModel.Id);
                if (success)
                {
                    BookmarksRepository.Instance.DeleteBySubscription(subscriptionViewModel.Id);
                    return Request.CreateResponse(HttpStatusCode.OK, new
                    {
                        Success = true,
                    });
                }
                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    Success = false,
                });

            }
            catch (Exception e)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new
                {
                    Success = false,
                    Error = e
                });
            }
        }

        [HttpPost]
        public HttpResponseMessage SaveMyChanges(SubscriptionViewModel subscriptionViewModel)
        {
            try
            {
                int portalId = ActiveModule.PortalID;
                bool hasInheritPermissions = SharedSettingsRepository.Instance.GetSettingsByGroupId(subscriptionViewModel.GroupId, portalId).InheritPermissions;
                string comparison = hasInheritPermissions ? subscriptionViewModel.GroupId : subscriptionViewModel.ReportId;
                if (!UserHasPermission(comparison))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new { Success = false });
                }

                // The subscription must already exist to link the bookmark; new subscriptions
                // persist their captured state on save instead.
                if (subscriptionViewModel.Id <= 0)
                {
                    return Request.CreateResponse(HttpStatusCode.OK, new { Success = false, Error = "NotSaved" });
                }

                var subscription = SubscriptionsRepository.Instance.GetSubscriptionById(subscriptionViewModel.Id);
                if (!UserCanManageSubscription(subscription, subscriptionViewModel))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new { Success = false });
                }

                SaveMyChangesBookmark(portalId, subscription.Id, subscription.ReportId, subscriptionViewModel.MyChangesState);
                var bookmark = BookmarksRepository.Instance.GetBookmarkBySubscription(portalId, subscriptionViewModel.Id);
                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    Success = true,
                    UpdatedOn = bookmark?.CreatedOn,
                });
            }
            catch (Exception e)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new { Success = false, Error = e });
            }
        }

        private static void SaveMyChangesBookmark(int portalId, int subscriptionId, string reportId, string state)
        {
            if (string.IsNullOrEmpty(state))
            {
                return;
            }

            BookmarksRepository.Instance.SaveOrUpdateSubscriptionBookmark(new Bookmark
            {
                PortalId = portalId,
                SubscriptionId = subscriptionId,
                ReportId = reportId,
                Name = $"subscription_{subscriptionId}",
                DisplayName = "My changes",
                State = state,
            });
        }

        [HttpGet]
        public HttpResponseMessage SearchUsers(string searchName, string workspaceId, string reportId)
        {
            try
            {
                CheckWorkspaceAndReport(ref workspaceId, ref reportId);
                string comparison = WorkspaceOrReport(workspaceId, reportId);
                if (!UserHasPermission(comparison))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new
                    {
                        Success = false,
                    });
                }
                int portalId = ActiveModule.PortalID;
                List<ObjectPermission> objectPermissions = ObjectPermissionsRepository.Instance.GetObjectPermissionsExtended(comparison, portalId)
                                    .Where(permission => permission.PermissionID == 1 && permission.AllowAccess)
                                    .ToList();
                RoleInfo administrators = RoleController.Instance.GetRoleByName(portalId, "Administrators");
                objectPermissions.Add(new ObjectPermission
                {
                    RoleName = "Administrators",
                    RoleID = administrators.RoleID
                });

                objectPermissions.Add(new ObjectPermission
                {
                    RoleName = "Superusers",
                    RoleID = -2
                });
                List<UserViewModel> users = new List<UserViewModel>();
                foreach (ObjectPermission permission in objectPermissions)
                {
                    if (permission.UserID != null)
                    {
                        UserInfo addingUser = UserController.GetUserById(portalId, permission.UserID.Value);

                        if ((addingUser != null && addingUser.DisplayName.ToLower().Contains(searchName.ToLower()))
                            || (addingUser != null && addingUser.Email.ToLower().Contains(searchName.ToLower())))
                        {
                            if (users.Where(user => user.UserID == addingUser.UserID).Count() == 0)
                            {
                                users.Add(new UserViewModel
                                {
                                    UserID = addingUser.UserID,
                                    DisplayName = addingUser.DisplayName,
                                    Email = addingUser.Email
                                });
                            }
                        }
                    }
                    else if (permission.RoleID != null)
                    {

                        List<UserInfo> roleUsers = null;
                        if (permission.RoleID == -2)
                        {
                            var superUserArrayList = UserController.GetUsers(includeDeleted: false, superUsersOnly: true, portalId: -1);
                            var superUserList = new List<UserInfo>();
                            foreach (UserInfo user in superUserArrayList)
                            {
                                superUserList.Add(user);
                            }
                            roleUsers = superUserList;
                        }
                        else
                        {
                            roleUsers = RoleController.Instance.GetUsersByRole(portalId, permission.RoleName).ToList();
                        }
                        foreach (UserInfo user in roleUsers)
                        {
                            if ((user.DisplayName.ToLower().Contains(searchName.ToLower()))
                                || (user != null && user.Email.ToLower().Contains(searchName.ToLower())))
                            {
                                if (users.Where(roleUser => roleUser.UserID == user.UserID).Count() == 0)
                                {
                                    users.Add(new UserViewModel
                                    {
                                        UserID = user.UserID,
                                        DisplayName = user.DisplayName,
                                        Email = user.Email
                                    });
                                }
                            }
                        }
                    }
                }
                if (users != null)
                {
                    return Request.CreateResponse(HttpStatusCode.OK, new
                    {
                        Success = true,
                        Data = users
                    });
                }
                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    Success = false,
                });
            }
            catch (Exception ex)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new
                {
                    Success = false,
                    Error = ex
                });
            }
        }

        [HttpGet]
        public HttpResponseMessage SearchRoles(string searchName, string workspaceId, string reportId)
        {
            try
            {
                CheckWorkspaceAndReport(ref workspaceId, ref reportId);
                string comparison = WorkspaceOrReport(workspaceId, reportId);
                if (!UserHasPermission(comparison))
                {
                    return Request.CreateResponse(HttpStatusCode.Unauthorized, new
                    {
                        Success = false,
                    });
                }
                int portalId = ActiveModule.PortalID;
                List<ObjectPermission> objectPermissions = ObjectPermissionsRepository.Instance.GetObjectPermissionsExtended(comparison, portalId)
                                    .Where(permission => permission.PermissionID == 1 && permission.AllowAccess)
                                    .ToList();
                List<RoleViewModel> roles = new List<RoleViewModel>();

                foreach (ObjectPermission permission in objectPermissions)
                {
                    if (permission.RoleID != null)
                    {
                        RoleInfo addingRole = RoleController.Instance.GetRoleById(portalId, permission.RoleID.Value);

                        if (addingRole != null && addingRole.RoleName.ToLower().Contains(searchName.ToLower()))
                        {
                            if (roles.Where(role => role.RoleID == addingRole.RoleID).Count() == 0)
                            {
                                roles.Add(new RoleViewModel
                                {
                                    RoleID = addingRole.RoleID,
                                    RoleName = addingRole.RoleName
                                });
                            }
                        }
                    }
                }
                if ("administrators".Contains(searchName.ToLower()))
                {
                    RoleInfo administrators = RoleController.Instance.GetRoleByName(portalId, "Administrators");

                    roles.Add(new RoleViewModel
                    {
                        RoleID = administrators.RoleID,
                        RoleName = administrators.RoleName
                    });
                }

                if (roles != null)
                {
                    return Request.CreateResponse(HttpStatusCode.OK, new
                    {
                        Success = true,
                        Data = roles
                    });
                }
                return Request.CreateResponse(HttpStatusCode.OK, new
                {
                    Success = false,
                });
            }
            catch (Exception ex)
            {
                return Request.CreateResponse(HttpStatusCode.InternalServerError, new
                {
                    Success = false,
                    Error = ex
                });
            }
        }

        private static bool UserCanManageAllSubscriptions(UserInfo user)
        {
            return user != null && (user.IsSuperUser || user.IsInRole("Administrators"));
        }

        private bool UserCanManageSubscription(Subscription subscription, SubscriptionViewModel request)
        {
            var currentUser = UserController.Instance.GetCurrentUserInfo();
            return subscription != null && subscription.PortalId == ActiveModule.PortalID &&
                subscription.GroupId == request.GroupId && subscription.ReportId == request.ReportId &&
                currentUser != null && currentUser.UserID >= 0 &&
                (UserCanManageAllSubscriptions(currentUser) || subscription.CreatedBy == currentUser.UserID) &&
                UserHasPermission(WorkspaceOrReport(subscription.GroupId, subscription.ReportId));
        }

        private bool UserHasPermission(string workspaceOrReport)
        {
            UserInfo currentUser = UserController.Instance.GetCurrentUserInfo();
            return PowerBIListViewExtensions.UserHasPermissionsToWorkspace(workspaceOrReport, currentUser, 1);
        }

        private bool SubscriberUserHasPermission(string workspaceOrReport, int portalId, int userId)
        {
            UserInfo user = UserController.GetUserById(portalId, userId);
            return user != null && PowerBIListViewExtensions.UserHasPermissionsToWorkspace(workspaceOrReport, user, 1);
        }

        private bool SubscriberRoleHasPermission(string workspaceOrReport, int portalId, int roleId)
        {
            RoleInfo administrators = RoleController.Instance.GetRoleByName(portalId, "Administrators");
            if (administrators != null && administrators.RoleID == roleId)
            {
                return true;
            }
            return ObjectPermissionsRepository.Instance.GetObjectPermissions(workspaceOrReport, portalId)
                .Any(permission => permission.PermissionID == 1 && permission.AllowAccess
                    && permission.RoleID.HasValue && permission.RoleID.Value == roleId);
        }

        private string WorkspaceOrReport(string workspaceId, string reportId)
        {
            int portalId = ActiveModule.PortalID;
            bool hasInheritPermissions = SharedSettingsRepository.Instance.GetSettingsByGroupId(workspaceId, portalId).InheritPermissions;
            return hasInheritPermissions ? workspaceId : reportId;
        }

        private void CheckWorkspaceAndReport(ref string workspaceId, ref string reportId)
        {
            var powerBISettingsGroupId = ActiveModule.TabModuleSettings["PowerBIEmbedded_SettingsGroupId"];
            var contentItemId = ActiveModule.TabModuleSettings["PowerBIEmbedded_ContentItemId"]?.ToString();

            if (powerBISettingsGroupId != null)
            {
                workspaceId = powerBISettingsGroupId.ToString();
            }

            if (!string.IsNullOrEmpty(contentItemId) && contentItemId.Length > 2)
            {
                reportId = contentItemId.Substring(2);
            }
        }
    }
}