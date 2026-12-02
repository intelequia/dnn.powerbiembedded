using DotNetNuke.PowerBI.Data.Models;
using System;
using System.Threading;
using System.Threading.Tasks;

namespace DotNetNuke.PowerBI.Components
{
    /// <summary>
    /// Supplies Power BI access tokens to long-running subscription processing. A subscription
    /// exports the report once per recipient (each one may have different RLS), which can take
    /// longer than the token lifetime. The token is renewed whenever its remaining validity is
    /// below <see cref="MinimumValidity"/>, so every export starts with enough time to finish.
    /// Thread-safe: the scheduled task processes subscriptions in parallel with a shared provider.
    /// </summary>
    public class SubscriptionTokenProvider
    {
        // Must cover a full export: pages + post + polling (5 min timeout per attempt, with
        // retries and Retry-After delays) + file download.
        public static readonly TimeSpan MinimumValidity = TimeSpan.FromMinutes(20);

        private readonly Common _common;
        private readonly PowerBISettings _setting;
        private readonly SemaphoreSlim _lock = new SemaphoreSlim(1, 1);
        private string _accessToken;
        private DateTimeOffset _expiresOn;

        public SubscriptionTokenProvider(Common common, PowerBISettings setting)
        {
            _common = common ?? throw new ArgumentNullException(nameof(common));
            _setting = setting ?? throw new ArgumentNullException(nameof(setting));
        }

        public async Task<string> GetAccessTokenAsync()
        {
            await _lock.WaitAsync().ConfigureAwait(false);
            try
            {
                if (_accessToken == null || _expiresOn - DateTimeOffset.UtcNow < MinimumValidity)
                {
                    var authenticationResult = await _common.AcquireFreshTokenAsync(_setting).ConfigureAwait(false);
                    _accessToken = authenticationResult.AccessToken;
                    _expiresOn = authenticationResult.ExpiresOn;
                }
                return _accessToken;
            }
            finally
            {
                _lock.Release();
            }
        }
    }
}
