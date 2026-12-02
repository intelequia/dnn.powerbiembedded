using DotNetNuke.Entities.Controllers;
using DotNetNuke.Entities.Portals;
using DotNetNuke.Entities.Users;
using DotNetNuke.Instrumentation;
using DotNetNuke.PowerBI.Data;
using DotNetNuke.PowerBI.Data.Bookmarks;
using DotNetNuke.PowerBI.Data.Models;
using DotNetNuke.PowerBI.Data.Subscriptions;
using DotNetNuke.PowerBI.Data.Subscriptions.Models;
using DotNetNuke.Security.Roles;
using DotNetNuke.Services.Mail;
using System;
using System.Collections.Generic;
using System.Configuration;
using System.IO;
using System.Linq;
using System.Net.Mail;
using System.Text;
using System.Threading.Tasks;
using System.Web.Hosting;
using MailPriority = DotNetNuke.Services.Mail.MailPriority;
using Subscription = DotNetNuke.PowerBI.Data.Subscriptions.Models.Subscription;
using UserInfo = DotNetNuke.Entities.Users.UserInfo;

namespace DotNetNuke.PowerBI.Components
{
    /// <summary>
    /// Encapsulates the logic to render and send a subscription report by email.
    /// Used both by the scheduled <c>SubscribeTask</c> and by the on-demand "Run now" action.
    /// </summary>
    public class SubscriptionProcessor
    {
        private static readonly ILog Logger = LoggerSource.Instance.GetLogger(typeof(SubscriptionProcessor));
        private readonly Common _common;
        private readonly Action<string> _logNote;

        public SubscriptionProcessor(Common common = null, Action<string> logNote = null)
        {
            _common = common ?? new Common();
            _logNote = logNote;
        }

        private void Note(string note)
        {
            _logNote?.Invoke(note);
        }

        /// <summary>
        /// Processes a single subscription.
        /// </summary>
        /// <param name="setting">Power BI settings for the subscription workspace.</param>
        /// <param name="tokenProvider">
        /// Supplies a Power BI access token with enough remaining validity before each export.
        /// </param>
        /// <param name="subscription">The subscription to process.</param>
        /// <param name="force">
        /// When <c>true</c> the subscription is sent immediately ignoring the enabled flag and the
        /// schedule, and the <c>LastProcessedOn</c> timestamp is not updated (used by "Run now").
        /// </param>
        /// <param name="subscribers">
        /// Optional explicit list of subscribers. When <c>null</c> the subscribers are loaded from
        /// the repository using the subscription id. Used by "Run now" to test the current selection.
        /// </param>
        public async Task ProcessSubscriptionAsync(PowerBISettings setting, SubscriptionTokenProvider tokenProvider, Subscription subscription, bool force = false, IList<SubscriptionSubscriber> subscribers = null)
        {
            var portalSettings = new PortalSettings(subscription.PortalId);

            if (!force && (!subscription.Enabled || !IsSubscriptionDue(subscription)))
            {
                return;
            }

            string bookmarkState = null;
            if (subscription.IncludeMyChanges)
            {
                bookmarkState = force ? subscription.MyChangesState : null;
                if (string.IsNullOrEmpty(bookmarkState))
                {
                    bookmarkState = BookmarksRepository.Instance.GetBookmarkBySubscription(subscription.PortalId, subscription.Id)?.State;
                }
                if (string.IsNullOrEmpty(bookmarkState))
                {
                    throw new InvalidOperationException($"Subscription '{subscription.Name}' includes My Changes but has no saved report state.");
                }
            }

            var subject = subscription.EmailSubject;

            // Resolve the permission object (workspace when inheriting, otherwise the report) and
            // load its permissions once, so access can be re-validated per recipient at send time.
            // This guarantees that subscribers whose permission was revoked after being added stop
            // receiving the report, for both the scheduled task and the "Run now" action.
            var permissionObjectId = setting.InheritPermissions ? subscription.GroupId : subscription.ReportId;
            var objectPermissions = ObjectPermissionsRepository.Instance.GetObjectPermissions(permissionObjectId, subscription.PortalId).ToList();

            var subscriptionSubscribers = subscribers ?? SubscriptionsSubscribersRepository.Instance.GetSubscribersBySubscription(subscription.Id);
            var userIds = subscriptionSubscribers
                .Where(subscriber => subscriber.UserId.HasValue)
                .Select(subscriber => subscriber.UserId.Value);

            // A failure for one recipient must not prevent the remaining recipients from
            // receiving the report. Failures are collected and reported once all are processed.
            var failedRecipients = new List<string>();

            foreach (var subscriptionSubscriber in subscriptionSubscribers)
            {
                if (subscriptionSubscriber.UserId != null)
                {
                    var userInfo = UserController.GetUserById(portalSettings.PortalId, (int)subscriptionSubscriber.UserId);
                    if (!UserCanAccess(objectPermissions, subscription.PortalId, userInfo))
                    {
                        Note($"Skipped subscriber '{userInfo?.Email ?? subscriptionSubscriber.UserId.ToString()}' for '{subscription.Name}': no permission to the report.");
                        continue;
                    }
                    await TrySendEmailAsync(setting, tokenProvider, subscription, userInfo, subject, portalSettings, bookmarkState, failedRecipients);
                }
                else
                {
                    await ProcessRoleSubscribersAsync(setting, tokenProvider, subscription, portalSettings, subscriptionSubscriber, userIds, subject, objectPermissions, bookmarkState, failedRecipients);
                }
            }

            Note($"Processed '{subscription.Name}'");

            if (!force)
            {
                subscription.LastProcessedOn = DateTime.Now;
                SubscriptionsRepository.Instance.EditSubscription(subscription);
            }

            if (failedRecipients.Count > 0)
            {
                throw new ApplicationException($"Subscription '{subscription.Name}' could not be sent to {failedRecipients.Count} recipient(s): {string.Join("; ", failedRecipients)}");
            }
        }

        private async Task TrySendEmailAsync(PowerBISettings setting, SubscriptionTokenProvider tokenProvider, Subscription subscription, UserInfo userInfo, string subject, PortalSettings portalSettings, string bookmarkState, IList<string> failedRecipients)
        {
            try
            {
                await SendEmailAsync(setting, tokenProvider, subscription, userInfo, subject, portalSettings, bookmarkState);
            }
            catch (Exception ex)
            {
                var recipient = userInfo?.Email ?? userInfo?.Username;
                Logger.Error($"Error sending subscription '{subscription.Name}' to '{recipient}'", ex);
                Note($"Error sending '{subscription.Name}' to '{recipient}': {ex.Message}");
                failedRecipients.Add($"{recipient} ({ex.Message})");
            }
        }

        public bool IsSubscriptionDue(Subscription subscription)
        {
            var timeZone = TimeZoneInfo.FindSystemTimeZoneById(subscription.TimeZone);
            var now = TimeZoneInfo.ConvertTime(DateTime.Now, timeZone);
            if (now.Date < subscription.StartDate.Date || now.Date > subscription.EndDate.Date ||
                now.TimeOfDay < subscription.RepeatTime)
            {
                return false;
            }

            if (subscription.LastProcessedOn.HasValue &&
                TimeZoneInfo.ConvertTimeBySystemTimeZoneId(subscription.LastProcessedOn.Value, subscription.TimeZone).Date >= now.Date)
            {
                return false;
            }

            if (subscription.RepeatPeriod == "Daily")
            {
                return true;
            }

            if (subscription.RepeatPeriod == "Weekly")
            {
                if (subscription.WeeklyDays == null)
                {
                    return now.DayOfWeek == subscription.StartDate.DayOfWeek;
                }
                HashSet<int> days;
                return TryParseDays(subscription.WeeklyDays, 0, 6, out days) && days.Contains((int)now.DayOfWeek);
            }

            if (subscription.RepeatPeriod == "Monthly")
            {
                if (subscription.LastDayOfMonth)
                {
                    return now.Day == DateTime.DaysInMonth(now.Year, now.Month);
                }
                if (subscription.MonthlyDays == null)
                {
                    return now.Day == subscription.StartDate.Day;
                }
                HashSet<int> days;
                return TryParseDays(subscription.MonthlyDays, 1, 31, out days) && days.Contains(now.Day);
            }

            return false;
        }

        public static bool IsValidSchedule(string repeatPeriod, string weeklyDays, string monthlyDays, bool lastDayOfMonth)
        {
            HashSet<int> days;
            switch (repeatPeriod)
            {
                case "Daily": return true;
                case "Weekly": return TryParseDays(weeklyDays, 0, 6, out days);
                case "Monthly": return lastDayOfMonth || TryParseDays(monthlyDays, 1, 31, out days);
                default: return false;
            }
        }

        private static bool TryParseDays(string value, int minimum, int maximum, out HashSet<int> days)
        {
            days = new HashSet<int>();
            if (string.IsNullOrWhiteSpace(value) || value.Length > (maximum == 6 ? 32 : 100))
            {
                return false;
            }

            foreach (var part in value.Split(','))
            {
                var range = part.Trim().Split('-');
                int first, last = 0;
                if (range.Length > 2 || !int.TryParse(range[0], out first) ||
                    (range.Length == 2 && !int.TryParse(range[1], out last)))
                {
                    return false;
                }
                if (range.Length == 1)
                {
                    last = first;
                }
                if (first < minimum || last > maximum || first > last)
                {
                    return false;
                }
                for (var day = first; day <= last; day++)
                {
                    days.Add(day);
                }
            }
            return days.Count > 0;
        }

        private string CreateEmailBody(Subscription subscription, string locale)
        {
            const string subscriptionName = "[[SubscriptionName]]";
            const string emailBody = "[[EmailBody]]";
            const string reportDate = "[[ReportDate]]";
            var templatePath = ResolveEmailTemplatePath(locale);

            var htmlBody = File.ReadAllText(templatePath);
            htmlBody = htmlBody.Replace(subscriptionName, subscription.Name);
            htmlBody = htmlBody.Replace(emailBody, subscription.Message);
            htmlBody = htmlBody.Replace(reportDate, DateTime.UtcNow.Date.ToShortDateString());

            return htmlBody;
        }

        /// <summary>
        /// Resolves the email template path for the recipient's language. Templates live under
        /// <c>Views\Emails</c>: the English default sits at the root and every other language has a
        /// subfolder named after its two-letter code (e.g. <c>es</c>, <c>de</c>). When no template
        /// exists for the recipient's language the English default is used.
        /// </summary>
        /// <param name="locale">The recipient's locale (e.g. <c>es-ES</c>); may be null or empty.</param>
        private string ResolveEmailTemplatePath(string locale)
        {
            // Explicit override always wins (backward compatibility).
            var overridePath = ConfigurationManager.AppSettings["PowerBI.Export.EmailTemplatePath"];
            if (!string.IsNullOrEmpty(overridePath))
                return overridePath;

            const string templateFileName = "emailtemplate.cshtml";
            var emailsRoot = HostingEnvironment.MapPath("~\\DesktopModules\\MVC\\PowerBiEmbedded\\Views\\Emails");
            var defaultPath = Path.Combine(emailsRoot, templateFileName);

            if (!string.IsNullOrEmpty(locale))
            {
                var language = locale.Split('-')[0].Trim().ToLowerInvariant();
                if (!string.IsNullOrEmpty(language))
                {
                    var localizedPath = Path.Combine(emailsRoot, language, templateFileName);
                    if (File.Exists(localizedPath))
                        return localizedPath;
                }
            }

            return defaultPath;
        }

        /// <summary>
        /// Determines the locale to use for a recipient, preferring the user's profile preferred
        /// locale and falling back to the portal default language.
        /// </summary>
        private static string GetRecipientLocale(UserInfo userInfo, PortalSettings portalSettings)
        {
            var preferredLocale = userInfo?.Profile?.PreferredLocale;
            if (!string.IsNullOrEmpty(preferredLocale))
                return preferredLocale;

            return portalSettings?.DefaultLanguage;
        }

        private async Task SendEmailAsync(PowerBISettings setting, SubscriptionTokenProvider tokenProvider, Subscription subscription, UserInfo userInfo, string subject, PortalSettings portalSettings, string bookmarkState)
        {
            // Build the email body in the recipient's language (falls back to English when no
            // localized template exists). The body is recipient-specific because the report name
            // token is replaced with the export result below.
            var htmlBody = CreateEmailBody(subscription, GetRecipientLocale(userInfo, portalSettings));
            var username = _common.GetUsernameProperty(subscription.ModuleId, userInfo);
            // Resolve the recipient's roles directly from the UserInfo already loaded by id
            // (see UserController.GetUserById above). The previous lookup by display name was
            // unreliable: display names aren't unique and GetUserByDisplayname could return null,
            // leaving an empty role list. When the dataset has IsEffectiveIdentityRolesRequired=true
            // Power BI rejects an EffectiveIdentity with no roles with "400 InvalidRequest".
            var roles = RoleController.Instance.GetUserRoles(userInfo, true);
            var roleList = roles.Select(role => role.RoleName).ToList();
            var rolesString = string.Join(",", roleList);
            const string reportName = "[[ReportName]]";

            var accessToken = await tokenProvider.GetAccessTokenAsync();
            var attachment = await _common.ExportPowerBIReport(Guid.Parse(subscription.ReportId), accessToken, setting, subscription.ReportPages, rolesString, username, portalSettings.DefaultLanguage.ToLower(), bookmarkState);

            if (attachment == null)
            {
                throw new ApplicationException($"There was an error processing the export for subscription '{subscription.Name}'.");
            }

            htmlBody = htmlBody.Replace(reportName, attachment.Name);

            byte[] attachmentContent;
            using (var memoryStream = new MemoryStream())
            {
                attachment.ContentStream.CopyTo(memoryStream);
                attachmentContent = memoryStream.ToArray();
            }

            var attachments = new List<MailAttachment>
            {
                new MailAttachment(attachment.Name, attachmentContent),
            };

            // The host email is read via HostController because this code runs on background
            // threads (scheduled task and "Run now" background work item) where there is no live
            // DI scope, and DNN's application-level service provider is internal (not reachable
            // from a module). HostController.Instance.GetString itself works fine; only the
            // Instance accessor carries an obsolete attribute, which is suppressed below.
#pragma warning disable CS0618 // Type or member is obsolete
            var hostEmail = HostController.Instance.GetString("HostEmail");
#pragma warning restore CS0618 // Type or member is obsolete
            var sendResult = Mail.SendMail(
                HostController.Instance.GetString("HostEmail"),
                userInfo.Email,
                string.Empty,
                string.Empty,
                string.Empty,
                MailPriority.Normal,
                subject,
                MailFormat.Html,
                Encoding.UTF8,
                htmlBody,
                attachments,
                string.Empty,
                string.Empty,
                string.Empty,
                string.Empty,
                true);
            if (!string.IsNullOrEmpty(sendResult))
            {
                throw new ApplicationException($"Error sending the subscription email to '{userInfo.Email}': {sendResult}");
            }
        }

        private async Task ProcessRoleSubscribersAsync(
            PowerBISettings setting,
            SubscriptionTokenProvider tokenProvider,
            Subscription subscription,
            PortalSettings portalSettings,
            SubscriptionSubscriber subscriptionSubscriber,
            IEnumerable<int> userIds,
            string subject,
            IList<ObjectPermission> objectPermissions,
            string bookmarkState,
            IList<string> failedRecipients)
        {
            var roleController = new RoleController();
            var roleInfo = roleController.GetRoleById(portalSettings.PortalId, (int)subscriptionSubscriber.RoleId);
            var userInfo = roleController.GetUsersByRole(portalSettings.PortalId, roleInfo.RoleName).ToList();

            foreach (var user in userInfo)
            {
                if (userIds.Contains(user.UserID))
                {
                    continue;
                }

                if (!UserCanAccess(objectPermissions, subscription.PortalId, user))
                {
                    Note($"Skipped role subscriber '{user.Email}' for '{subscription.Name}': no permission to the report.");
                    continue;
                }

                if (Mail.IsValidEmailAddress(user.Email, subscription.PortalId))
                {
                    await TrySendEmailAsync(setting, tokenProvider, subscription, user, subject, portalSettings, bookmarkState, failedRecipients);
                }
            }
        }

        /// <summary>
        /// Re-validates, against a pre-loaded permission set, whether <paramref name="user"/> still
        /// has view access to the subscription's report/workspace. Mirrors
        /// <see cref="Data.ObjectPermissionsRepository.HasPermissions"/> but evaluates in memory to
        /// avoid a database round-trip per recipient.
        /// </summary>
        private static bool UserCanAccess(IList<ObjectPermission> objectPermissions, int portalId, UserInfo user)
        {
            const int viewPermissionId = 1;
            const int allUsersRoleId = -1;

            if (user == null)
            {
                return false;
            }

            if (user.IsSuperUser)
            {
                return true;
            }

            if (objectPermissions.Any(permission => permission.RoleID == allUsersRoleId))
            {
                return true;
            }

            var userRoleIds = RoleController.Instance.GetRoles(portalId, role => user.Roles.Contains(role.RoleName))
                .Select(role => role.RoleID)
                .ToList();

            return objectPermissions.Any(permission => permission.PermissionID == viewPermissionId
                && permission.AllowAccess
                && (
                    (permission.UserID.HasValue && permission.UserID.Value == user.UserID)
                    || (permission.RoleID.HasValue && userRoleIds.Contains(permission.RoleID.Value))
                ));
        }
    }
}
