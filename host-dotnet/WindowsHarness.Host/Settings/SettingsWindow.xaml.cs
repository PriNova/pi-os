using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using WindowsHarness.Host.Diagnostics;
using WindowsHarness.Host.Http;

namespace WindowsHarness.Host.Settings;

/// <summary>
/// Settings page opened from the tray icon menu (mirrors the pi model
/// picker flow: load catalog -> pick provider/model -> pick a reasoning
/// effort that THIS model supports -> apply). Applies the choice to the
/// node harness, which stores it and uses it for every NEW invocation.
/// </summary>
public partial class SettingsWindow : Window
{
    /// <summary>How long the settings page waits for a cold-started harness
    /// before surfacing the terminal "unreachable" error.</summary>
    private static readonly TimeSpan StartupTimeout = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan RetryDelay = TimeSpan.FromMilliseconds(800);
    private static readonly ComputerUseSettingsData DefaultComputerUseSettings =
        new("cua-repl", "root", "allow", [], true, true);

    private const string RootScopeHint =
        "Windows root: operates across all apps and the desktop without window focus restrictions.";
    private const string PinnedWindowScopeHint =
        "Pinned window: restricts CUA REPL to the single window active at Ctrl+Alt+Space.";

    private readonly NodeInvoker _invoker;
    private readonly CancellationTokenSource _loadCts = new();
    private IReadOnlyList<ModelInfo> _models = [];
    private ModelSelectionStatus? _current;
    /// <summary>True while combos are populated programmatically.</summary>
    private bool _populating;
    /// <summary>True only when GET /settings/computer-use succeeded; prevents Save from overwriting stored settings with defaults.</summary>
    private bool _computerUseLoaded;
    /// <summary>True only when GET /settings/realtime-voice succeeded.</summary>
    private bool _realtimeVoiceLoaded;
    private bool _voiceAuthConfigured;
    private bool _closed;

    /// <summary>Raised after computer-use settings are persisted to the node harness.</summary>
    public event Action<ComputerUseSettingsData>? ComputerUseSettingsSaved;

    /// <summary>Raised after realtime-voice settings are persisted to the node harness.</summary>
    public event Action<RealtimeVoiceSettingsData>? RealtimeVoiceSettingsSaved;

    public SettingsWindow(NodeInvoker invoker)
    {
        InitializeComponent();
        _invoker = invoker;
        Closed += (_, _) =>
        {
            if (_closed) return;
            _closed = true;
            _loadCts.Cancel();
            _loadCts.Dispose();
        };
        Loaded += (_, _) => _ = LoadAsync();
    }

    /// <summary>Waits for a cold-started harness (indeterminate progress +
    /// silent health-poll retries), then prefills provider/model/effort.
    /// Empty catalogs and permanent errors are terminal; temporary failures
    /// retry until <see cref="StartupTimeout"/>. Cancel closes silently.</summary>
    internal async Task LoadAsync()
    {
        if (_closed) return;
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(_loadCts.Token);
        timeoutCts.CancelAfter(StartupTimeout);
        var ct = timeoutCts.Token;
        SetLoading(true);
        Status("Waiting for the agent harness to start…");

        try
        {
            // Phase 1: cheap readiness probe. Avoids hammering
            // ModelRuntime.create() while node is not even listening yet.
            while (!await _invoker.CheckHealthAsync(ct))
            {
                Status("Waiting for the agent harness to start…");
                await Task.Delay(RetryDelay, ct);
            }

            Status("Loading models from the agent harness…");
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                var result = await _invoker.GetModelCatalogAsync(ct);
                ct.ThrowIfCancellationRequested();
                var catalog = result.Catalog;
                if (catalog is not null)
                {
                    if (catalog.Models.Count == 0)
                    {
                        AccountsTab.IsSelected = true;
                        Fail("Connect an account to load models.");
                        return;
                    }
                    var computerUseTask = _invoker.GetComputerUseSettingsAsync(ct);
                    var voiceSettingsTask = _invoker.GetRealtimeVoiceSettingsAsync(ct);
                    await Task.WhenAll(computerUseTask, voiceSettingsTask);
                    ct.ThrowIfCancellationRequested();
                    PopulateFromCatalog(catalog, computerUseTask.Result, voiceSettingsTask.Result);
                    return;
                }
                if (!result.CanRetry)
                {
                    Fail(result.Error ?? "Could not load the model catalog.");
                    return;
                }
                Status("Waiting for the agent harness to start…");
                await Task.Delay(RetryDelay, ct);
            }
        }
        catch (OperationCanceledException) when (_closed)
        {
            // Window closed mid-load: nothing to report.
        }
        catch (OperationCanceledException) when (timeoutCts.IsCancellationRequested)
        {
            Fail("The agent harness did not finish loading models within 60 seconds. "
                + "Make sure pi-os is running, then reopen settings.");
        }
    }

    private void PopulateFromCatalog(
        ModelCatalog catalog,
        ComputerUseSettingsData? computerUse,
        RealtimeVoiceSettingsEnvelope? voiceSettings)
    {
        _models = catalog.Models;
        _current = catalog.Current;

        _populating = true;
        ProviderBox.ItemsSource = _models.Select(m => m.Provider).Distinct().ToList();
        // Prefer the stored selection; otherwise start at the first provider.
        ProviderBox.SelectedItem = _current is not null
            && _models.Any(m => m.Provider == _current.Provider)
                ? _current.Provider
                : _models[0].Provider;
        _populating = false;

        // SelectionChanged was suppressed above, so fill the dependent
        // combos directly (provider -> models -> efforts).
        PopulateModels();

        SetLoading(false);
        ProviderBox.IsEnabled = true;
        ModelBox.IsEnabled = true;
        EffortBox.IsEnabled = true;

        if (computerUse is not null)
        {
            _computerUseLoaded = true;
            PopulateComputerUseSettings(computerUse);
            LegacyHostBackendCheck.IsEnabled = true;
            UpdateComputerUseControlStates();
            Status($"{_models.Count} models with configured authentication.");
        }
        else
        {
            _computerUseLoaded = false;
            PopulateComputerUseSettings(DefaultComputerUseSettings);
            LegacyHostBackendCheck.IsEnabled = false;
            CuaOptionsPanel.IsEnabled = false;
            UpdateComputerUseControlStates();
            Status($"{_models.Count} models loaded. Computer-use settings could not be read and will not be modified on Save.");
        }

        if (voiceSettings?.Current is { } voice)
        {
            _realtimeVoiceLoaded = true;
            PopulateRealtimeVoiceSettings(voice, voiceSettings.AuthConfigured);
            SetRealtimeVoiceEnabled(true);
        }
        else
        {
            _realtimeVoiceLoaded = false;
            VoiceAuthStatusLabel.Text = "Realtime voice settings could not be read and will not be modified on Save.";
            VoiceAuthStatusLabel.Foreground = System.Windows.Media.Brushes.IndianRed;
            SetRealtimeVoiceEnabled(false);
        }

        SaveButton.IsEnabled = true;
    }

    private void PopulateRealtimeVoiceSettings(RealtimeVoiceSettingsData voice, bool authConfigured)
    {
        _voiceAuthConfigured = authConfigured;
        _populating = true;
        var voices = voice.SupportedVoices is { Count: > 0 } ? voice.SupportedVoices : [voice.Voice];
        VoiceBox.ItemsSource = voices;
        VoiceBox.SelectedItem = voices.Contains(voice.Voice) ? voice.Voice : voices[0];
        VoicePromptBox.Text = voice.SystemPrompt;
        VoiceHotkeyCheck.IsChecked = voice.HotkeyEnabled;
        _populating = false;

        VoiceLogin.Visibility = authConfigured ? Visibility.Collapsed : Visibility.Visible;
        VoiceAuthStatusLabel.Text = authConfigured
            ? "Codex OAuth: connected (ready for WebRTC Realtime Voice)."
            : "Codex OAuth: not configured. Sign in with ChatGPT to use Realtime Voice.";
        VoiceAuthStatusLabel.Foreground = authConfigured
            ? new System.Windows.Media.SolidColorBrush(System.Windows.Media.Color.FromRgb(0x4A, 0xDE, 0x80))
            : new System.Windows.Media.SolidColorBrush(System.Windows.Media.Color.FromRgb(0xFB, 0xBF, 0x24));
    }

    private void SetRealtimeVoiceEnabled(bool enabled)
    {
        VoiceHotkeyCheck.IsEnabled = enabled;
        VoiceBox.IsEnabled = enabled;
        VoicePromptBox.IsEnabled = enabled;
        VoiceResetButton.IsEnabled = enabled;
    }

    private RealtimeVoiceSettingsData ReadRealtimeVoiceSettings()
    {
        var voice = VoiceBox.SelectedItem as string ?? "cove";
        var prompt = VoicePromptBox.Text ?? string.Empty;
        var hotkeyEnabled = VoiceHotkeyCheck.IsChecked == true;
        return new RealtimeVoiceSettingsData(voice, prompt, hotkeyEnabled);
    }

    private async void OnResetVoiceClick(object sender, RoutedEventArgs e)
    {
        await ResetRealtimeVoiceAsync();
    }

    internal async Task<bool> ResetRealtimeVoiceAsync()
    {
        if (!_realtimeVoiceLoaded) return false;
        VoiceResetButton.IsEnabled = false;
        var reset = await _invoker.ResetRealtimeVoiceSettingsAsync();
        VoiceResetButton.IsEnabled = true;
        if (reset is null)
        {
            Status("Could not reset realtime voice settings.", error: true);
            return false;
        }

        PopulateRealtimeVoiceSettings(reset, _voiceAuthConfigured);
        RealtimeVoiceSettingsSaved?.Invoke(reset);
        Status("Realtime voice settings reset to defaults.");
        return true;
    }

    private void PopulateComputerUseSettings(ComputerUseSettingsData settings)
    {
        _populating = true;
        LegacyHostBackendCheck.IsChecked = string.Equals(settings.Backend, "host", StringComparison.Ordinal);
        SelectTagOrDefault(ScopeBox, settings.Scope, DefaultComputerUseSettings.Scope);
        SelectTagOrDefault(ConsentBox, settings.ConsentMode, DefaultComputerUseSettings.ConsentMode);
        AllowlistBox.Text = string.Join(", ", settings.Allowlist ?? []);
        AllowSystemInputCheck.IsChecked = settings.AllowSystemInput;
        InputGapCheck.IsChecked = settings.InputGapEnabled;
        _populating = false;

        UpdateComputerUseControlStates();
    }

    private static void SelectTagOrDefault(ComboBox box, string? value, string fallback)
    {
        box.SelectedValue = value;
        if (box.SelectedIndex < 0)
        {
            box.SelectedValue = fallback;
        }
    }

    private void UpdateComputerUseControlStates()
    {
        var isCua = LegacyHostBackendCheck.IsChecked != true;
        CuaOptionsPanel.Visibility = isCua ? Visibility.Visible : Visibility.Collapsed;
        CuaOptionsPanel.IsEnabled = isCua && LegacyHostBackendCheck.IsEnabled;

        var isPinned = string.Equals(ScopeBox.SelectedValue as string, "pinned-window", StringComparison.Ordinal);
        ScopeHintText.Text = isPinned ? PinnedWindowScopeHint : RootScopeHint;

        var isAllowlist = string.Equals(ConsentBox.SelectedValue as string, "allowlist", StringComparison.Ordinal);
        AllowlistPanel.Visibility = isAllowlist ? Visibility.Visible : Visibility.Collapsed;
        AllowlistBox.IsEnabled = isCua && isAllowlist && LegacyHostBackendCheck.IsEnabled;
    }

    private ComputerUseSettingsData ReadComputerUseSettings()
    {
        var backend = LegacyHostBackendCheck.IsChecked == true ? "host" : "cua-repl";
        var scope = ScopeBox.SelectedValue as string ?? DefaultComputerUseSettings.Scope;
        var consentMode = ConsentBox.SelectedValue as string ?? DefaultComputerUseSettings.ConsentMode;
        var allowlist = (AllowlistBox.Text ?? string.Empty)
            .Split([',', '\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

        return new ComputerUseSettingsData(
            Backend: backend,
            Scope: scope,
            ConsentMode: consentMode,
            Allowlist: allowlist,
            AllowSystemInput: AllowSystemInputCheck.IsChecked == true,
            InputGapEnabled: InputGapCheck.IsChecked == true);
    }

    private void OnBackendChanged(object sender, RoutedEventArgs e)
    {
        if (_populating) return;
        UpdateComputerUseControlStates();
    }

    private void OnScopeChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_populating) return;
        UpdateComputerUseControlStates();
    }

    private void OnConsentChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_populating) return;
        UpdateComputerUseControlStates();
    }

    /// <summary>Terminal failure: hide the spinner, keep combos disabled.</summary>
    private void Fail(string message)
    {
        SetLoading(false);
        Status(message, error: true);
    }

    private void SetLoading(bool loading)
    {
        LoadingBar.Visibility = loading ? Visibility.Visible : Visibility.Collapsed;
        if (loading)
        {
            ProviderBox.IsEnabled = false;
            ModelBox.IsEnabled = false;
            EffortBox.IsEnabled = false;
            LegacyHostBackendCheck.IsEnabled = false;
            CuaOptionsPanel.IsEnabled = false;
            SetRealtimeVoiceEnabled(false);
            SaveButton.IsEnabled = false;
        }
        // loading=false only hides the spinner; the caller enables
        // combos + Save on success, or leaves them disabled on failure.
    }

    private void OnProviderChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_populating) return;
        PopulateModels();
    }

    /// <summary>Fills the model combo for the selected provider and keeps
    /// the stored model selected when it lives in this provider.</summary>
    private void PopulateModels()
    {
        if (ProviderBox.SelectedItem is not string provider) return;

        var previousModelId = _current?.ModelId;
        _populating = true;
        var providerModels = _models.Where(m => m.Provider == provider)
            .OrderBy(m => m.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();
        ModelBox.ItemsSource = providerModels;
        // Keep showing the stored model when it lives in this provider.
        ModelBox.SelectedItem = providerModels.FirstOrDefault(m => m.Id == previousModelId)
            ?? providerModels.FirstOrDefault();
        _populating = false;

        PopulateEfforts();
    }

    private void OnModelChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_populating) return;
        PopulateEfforts();
    }

    /// <summary>Effort options come from the selected model itself
    /// (harness reports each model's supported thinking levels).</summary>
    private void PopulateEfforts()
    {
        if (ModelBox.SelectedItem is not ModelInfo model) return;

        ImageSupportLabel.Text = model.SupportsImages ? "Image input: supported" : "Image input: not supported";
        _populating = true;
        EffortBox.ItemsSource = model.ThinkingLevels;
        var stored = _current?.ThinkingLevel;
        EffortBox.SelectedItem = stored is not null && model.ThinkingLevels.Contains(stored)
            ? stored
            : model.ThinkingLevels.FirstOrDefault(); // "off" first — explicit choice.
        _populating = false;
    }

    internal static bool ShouldSaveComputerUseSettings(bool loaded) => loaded;

    private async void OnSaveClick(object sender, RoutedEventArgs e)
    {
        await SaveAsync();
    }

    internal async Task<bool> SaveAsync()
    {
        if (ProviderBox.SelectedItem is not string provider
            || ModelBox.SelectedItem is not ModelInfo model
            || EffortBox.SelectedItem is not string effort)
        {
            return false;
        }

        SaveButton.IsEnabled = false;
        Status("Applying…");

        var error = await _invoker.SetModelAsync(provider, model.Id, effort);
        if (error is not null)
        {
            Status($"Not applied: {error}", error: true);
            SaveButton.IsEnabled = true; // Let the user correct or cancel.
            return false;
        }

        if (ShouldSaveComputerUseSettings(_computerUseLoaded))
        {
            var computerUse = ReadComputerUseSettings();
            var cuError = await _invoker.SetComputerUseSettingsAsync(computerUse);
            if (cuError is not null)
            {
                Status($"Not applied: {cuError}", error: true);
                SaveButton.IsEnabled = true; // Let the user correct or cancel.
                return false;
            }

            ComputerUseSettingsSaved?.Invoke(computerUse);
            Log.Info($"Settings page applied model {provider}/{model.Id} effort={effort}, computerUse={computerUse.Backend}/{computerUse.Scope}");
        }
        else
        {
            Log.Info($"Settings page applied model {provider}/{model.Id} effort={effort}, computerUse=unchanged");
        }

        if (_realtimeVoiceLoaded)
        {
            var voice = ReadRealtimeVoiceSettings();
            var voiceError = await _invoker.SetRealtimeVoiceSettingsAsync(
                voice.Voice, voice.SystemPrompt, voice.HotkeyEnabled);
            if (voiceError is not null)
            {
                Status($"Not applied: {voiceError}", error: true);
                SaveButton.IsEnabled = true;
                return false;
            }

            RealtimeVoiceSettingsSaved?.Invoke(voice);
        }

        Close();
        return true;
    }

    /// <summary>Cancel = close without applying. Selections only take
    /// effect on Save, so nothing needs reverting.</summary>
    private void OnCancelClick(object sender, RoutedEventArgs e) => Close();

    private void Status(string message, bool error = false)
    {
        StatusText.Text = message;
        StatusText.Foreground = error
            ? System.Windows.Media.Brushes.IndianRed
            : new System.Windows.Media.SolidColorBrush(
                System.Windows.Media.Color.FromRgb(0x9E, 0x9E, 0x9E));
    }
}
