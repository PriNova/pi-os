using System.Net.Http;
using System.Net.Http.Json;
using WindowsHarness.Contracts;

namespace WindowsHarness.Host.Http;

internal sealed record AccountInfo(bool Configured, bool Stored);
internal sealed record AccountReply(string State, AccountInfo? Codex = null, AccountInfo? Router = null,
    string? Url = null, bool Manual = false);

public sealed partial class NodeInvoker
{
    internal async Task<AccountReply> AccountAsync(object command, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/accounts")
        {
            Content = JsonContent.Create(command)
        };
        AddToken(request);
        using var response = await _client.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<AccountReply>(ContractsJson.Options, ct)
            ?? throw new HttpRequestException();
    }
}
