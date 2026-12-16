using System.Net;
using System.Net.Http;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Text.Json;
using System.Windows.Threading;
using WindowsHarness.Host.Http;
using WindowsHarness.Host.Settings;

namespace WindowsHarness.Host.Tests;

public sealed class SettingsWindowTests
{
    private const string CatalogJson =
        "{\"models\":[{\"provider\":\"fixture\",\"id\":\"model-a\",\"name\":\"Model A\",\"reasoning\":true,\"thinkingLevels\":[\"off\",\"high\"],\"supportsImages\":true}],\"current\":{\"provider\":\"fixture\",\"modelId\":\"model-a\",\"thinkingLevel\":\"high\"}}";

    private sealed class FixtureHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => respond(request, cancellationToken);
    }

    [Theory]
    [InlineData(true, true)]
    [InlineData(false, false)]
    public void ShouldSaveComputerUseSettingsMatchesLoadedState(bool loaded, bool expected)
    {
        Assert.Equal(expected, SettingsWindow.ShouldSaveComputerUseSettings(loaded));
    }

    [Fact]
    public void FailedComputerUseLoadDisablesControlsAndSaveDoesNotOverwriteComputerUse() => OnStaAsync(async () =>
    {
        var requests = new List<(HttpMethod Method, string Path)>();
        using var handler = new FixtureHandler((request, _) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            requests.Add((request.Method, path));
            return Task.FromResult(path switch
            {
                "/health" => JsonResponse(HttpStatusCode.OK, "{}"),
                "/models" => JsonResponse(HttpStatusCode.OK, CatalogJson),
                "/settings/computer-use" when request.Method == HttpMethod.Get => JsonResponse(HttpStatusCode.InternalServerError, "{}"),
                "/settings/model" when request.Method == HttpMethod.Post => JsonResponse(HttpStatusCode.OK, "{}"),
                _ => throw new InvalidOperationException($"Unexpected request: {request.Method} {path}"),
            });
        });
        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var window = new SettingsWindow(new NodeInvoker("fixture-token", client));
        var savedEvents = new List<ComputerUseSettingsData>();
        window.ComputerUseSettingsSaved += savedEvents.Add;

        await window.LoadAsync();

        Assert.False(window.LegacyHostBackendCheck.IsEnabled);
        Assert.False(window.CuaOptionsPanel.IsEnabled);
        Assert.True(window.SaveButton.IsEnabled);
        Assert.Equal(
            "1 models loaded. Computer-use settings could not be read and will not be modified on Save.",
            window.StatusText.Text);

        Assert.True(await window.SaveAsync());
        Assert.Contains((HttpMethod.Post, "/settings/model"), requests);
        Assert.DoesNotContain((HttpMethod.Post, "/settings/computer-use"), requests);
        Assert.Empty(savedEvents);
    });

    [Fact]
    public void LoadedComputerUseSettingsArePreservedAndPostedOnSave() => OnStaAsync(async () =>
    {
        var requests = new List<(HttpMethod Method, string Path)>();
        string? postedComputerUseJson = null;
        using var handler = new FixtureHandler(async (request, ct) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            requests.Add((request.Method, path));
            if (path == "/settings/computer-use" && request.Method == HttpMethod.Post)
            {
                postedComputerUseJson = await request.Content!.ReadAsStringAsync(ct);
                return JsonResponse(HttpStatusCode.OK, "{\"current\":{}}");
            }

            return path switch
            {
                "/health" => JsonResponse(HttpStatusCode.OK, "{}"),
                "/models" => JsonResponse(HttpStatusCode.OK, CatalogJson),
                "/settings/computer-use" => JsonResponse(
                    HttpStatusCode.OK,
                    "{\"current\":{\"backend\":\"cua-repl\",\"scope\":\"pinned-window\",\"consentMode\":\"allowlist\",\"allowlist\":[\"calc.exe\"],\"allowSystemInput\":true,\"inputGapEnabled\":false}}"),
                "/settings/model" when request.Method == HttpMethod.Post => JsonResponse(HttpStatusCode.OK, "{}"),
                _ => throw new InvalidOperationException($"Unexpected request: {request.Method} {path}"),
            };
        });
        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var window = new SettingsWindow(new NodeInvoker("fixture-token", client));
        var savedEvents = new List<ComputerUseSettingsData>();
        window.ComputerUseSettingsSaved += savedEvents.Add;

        await window.LoadAsync();

        Assert.True(window.LegacyHostBackendCheck.IsEnabled);
        Assert.False(window.LegacyHostBackendCheck.IsChecked);
        Assert.True(window.CuaOptionsPanel.IsEnabled);
        Assert.Equal(System.Windows.Visibility.Visible, window.CuaOptionsPanel.Visibility);
        Assert.True(window.SaveButton.IsEnabled);
        Assert.Equal("1 models with configured authentication.", window.StatusText.Text);

        // Toggling legacy host-dotnet switch collapses CUA options and persists backend="host".
        window.LegacyHostBackendCheck.IsChecked = true;
        Assert.Equal(System.Windows.Visibility.Collapsed, window.CuaOptionsPanel.Visibility);
        window.LegacyHostBackendCheck.IsChecked = false;
        Assert.Equal(System.Windows.Visibility.Visible, window.CuaOptionsPanel.Visibility);

        Assert.True(await window.SaveAsync());
        Assert.Contains((HttpMethod.Post, "/settings/model"), requests);
        Assert.Contains((HttpMethod.Post, "/settings/computer-use"), requests);
        var saved = Assert.Single(savedEvents);
        Assert.Equal("cua-repl", saved.Backend);
        Assert.Equal("pinned-window", saved.Scope);
        Assert.Equal("allowlist", saved.ConsentMode);
        Assert.Equal(new[] { "calc.exe" }, saved.Allowlist);
        Assert.True(saved.AllowSystemInput);
        Assert.False(saved.InputGapEnabled);
        Assert.NotNull(postedComputerUseJson);
        using var doc = JsonDocument.Parse(postedComputerUseJson);
        Assert.Equal("cua-repl", doc.RootElement.GetProperty("backend").GetString());
        Assert.Equal("pinned-window", doc.RootElement.GetProperty("scope").GetString());
        Assert.Equal("allowlist", doc.RootElement.GetProperty("consentMode").GetString());
        Assert.Equal(new[] { "calc.exe" }, doc.RootElement.GetProperty("allowlist").EnumerateArray().Select(x => x.GetString()).ToArray());
        Assert.True(doc.RootElement.GetProperty("allowSystemInput").GetBoolean());
        Assert.False(doc.RootElement.GetProperty("inputGapEnabled").GetBoolean());
    });

    [Fact]
    public void ClosingWindowMidLoadCancelsCleanlyWithoutObjectDisposedException() => OnStaAsync(async () =>
    {
        var healthStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var handler = new FixtureHandler(async (_, ct) =>
        {
            healthStarted.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            return JsonResponse(HttpStatusCode.OK, "{}");
        });
        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var window = new SettingsWindow(new NodeInvoker("fixture-token", client));

        var loadTask = window.LoadAsync();
        await healthStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        window.Close();
        await loadTask.WaitAsync(TimeSpan.FromSeconds(5));
    });

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static void OnStaAsync(Func<Task> action)
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            var dispatcher = Dispatcher.CurrentDispatcher;
            SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(dispatcher));
            var frame = new DispatcherFrame();
            async void Run()
            {
                try
                {
                    await action();
                }
                catch (Exception ex)
                {
                    failure = ex;
                }
                finally
                {
                    frame.Continue = false;
                }
            }

            dispatcher.BeginInvoke(Run);
            Dispatcher.PushFrame(frame);
            dispatcher.InvokeShutdown();
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        if (failure is not null) ExceptionDispatchInfo.Capture(failure).Throw();
    }
}
