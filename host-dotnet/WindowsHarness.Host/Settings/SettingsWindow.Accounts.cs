using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using WindowsHarness.Host.Http;

namespace WindowsHarness.Host.Settings;

public partial class SettingsWindow
{
    private CancellationTokenSource? _login;
    private string? _redirectUrl;
    private int _accountRevision;

    private async void OnAccountsSelected(object sender, DependencyPropertyChangedEventArgs e)
    {
        if (e.NewValue is true && !_closed) await ReadAccountsAsync();
    }

    private async Task ReadAccountsAsync()
    {
        var revision = ++_accountRevision;
        static string Describe(AccountInfo? info) => info switch
        {
            { Configured: true, Stored: true } => "configured",
            { Configured: true } => "configured externally",
            { Stored: true } => "stored credential unavailable",
            _ => "not configured"
        };
        try
        {
            var reply = await _invoker.AccountAsync(new { action = "providers" }, _loadCts.Token);
            if (_closed || revision != _accountRevision) return;
            if (reply.State != "ready") throw new InvalidOperationException();
            CodexStatus.Text = $"ChatGPT / Codex — {Describe(reply.Codex)}";
            RouterStatus.Text = $"OpenRouter — {Describe(reply.Router)}";
            CodexLogout.IsEnabled = reply.Codex?.Stored == true;
            RouterLogout.IsEnabled = reply.Router?.Stored == true;
        }
        catch
        {
            if (!_closed && revision == _accountRevision) AccountMessage.Text = "Could not read account status.";
        }
    }

    private void OnStopLogin(object sender, RoutedEventArgs e) => _login?.Cancel();

    private void OnRedirect(object sender, RoutedEventArgs e)
    {
        _redirectUrl = Redirect.Password;
        Redirect.Clear();
    }

    private async void OnLogin(object sender, RoutedEventArgs e)
    {
        AccountsTab.IsSelected = true;
        await ChangeAccountAsync(null);
    }

    private async void OnSaveKey(object sender, RoutedEventArgs e)
    {
        var value = RouterKey.Password;
        RouterKey.Clear();
        await ChangeAccountAsync(new { action = "key", value });
    }

    private async void OnLogout(object sender, RoutedEventArgs e)
    {
        if (MessageBox.Show(this, "Remove this shared credential from pi-os and pi? Environment keys remain active.",
            "Remove credential", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) == MessageBoxResult.Yes)
            await ChangeAccountAsync(new { action = "logout", provider = ((Button)sender).Tag });
    }

    private async Task ChangeAccountAsync(object? command)
    {
        if (_closed || !AccountActions.IsEnabled) return;
        AccountActions.IsEnabled = VoiceLogin.IsEnabled = false;
        AccountMessage.Text = "Updating account…";
        try
        {
            var ct = _loadCts.Token;
            var reply = command == null ? await BrowserLoginAsync(ct) : await _invoker.AccountAsync(command, ct);
            if (_closed) return;
            if (reply.State != "done")
            {
                AccountMessage.Text = reply.State switch
                {
                    "busy" => "Another account change is running.",
                    "invalid" => "Check your OpenRouter key.",
                    "cancelled" => "Sign-in cancelled or timed out.",
                    _ => "Account update failed. Please try again."
                };
                return;
            }
            AccountMessage.Text = "Account updated. Select a model on the Model tab.";
            await ReadAccountsAsync();
            await LoadAsync();
        }
        catch (OperationCanceledException) when (_login?.IsCancellationRequested == true)
        {
            AccountMessage.Text = "Sign-in cancelled.";
        }
        catch
        {
            if (!_closed) AccountMessage.Text = "Could not finish the account change. Check your connection and retry.";
        }
        finally
        {
            _login?.Dispose();
            _login = null;
            _redirectUrl = null;
            Redirect.Clear();
            LoginPanel.Visibility = Visibility.Collapsed;
            AccountActions.IsEnabled = VoiceLogin.IsEnabled = true;
        }
    }

    private async Task<AccountReply> BrowserLoginAsync(CancellationToken parent)
    {
        _login = CancellationTokenSource.CreateLinkedTokenSource(parent);
        var ct = _login.Token;
        var id = Guid.NewGuid().ToString("N");
        LoginPanel.Visibility = Visibility.Visible;
        var opened = false;
        try
        {
            var reply = await _invoker.AccountAsync(new { action = "login", id }, ct);
            while (reply.State is "pending" or "invalid")
            {
                if (!opened && reply.Url is { } url)
                {
                    var uri = new Uri(url);
                    if (uri.Scheme != "https" || uri.Host != "auth.openai.com" || !uri.IsDefaultPort)
                        throw new InvalidOperationException();
                    Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
                    opened = true;
                    AccountMessage.Text = "Finish signing in in your browser.";
                }
                if (reply.State == "invalid") AccountMessage.Text = "Paste the complete localhost redirect URL.";
                await Task.Delay(500, ct);
                var value = _redirectUrl;
                _redirectUrl = null;
                reply = await _invoker.AccountAsync(new { action = value == null ? "status" : "callback", id, value }, ct);
            }
            return reply;
        }
        catch
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            try { await _invoker.AccountAsync(new { action = "cancel", id }, timeout.Token); }
            catch { /* The harness also expires abandoned sessions. */ }
            throw;
        }
    }
}
