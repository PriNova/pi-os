using System;
using System.IO;
using WindowsHarness.Host.Supervisor;

namespace WindowsHarness.Host.Tests;

public sealed class NodeSupervisorTests
{
    [Fact]
    public void DefaultJobLimitFlagsEnableKillOnCloseAndSilentBreakaway()
    {
        const uint killOnJobClose = 0x00002000;
        const uint silentBreakawayOk = 0x00001000;

        Assert.Equal(killOnJobClose, NodeSupervisor.JobNative.JOB_OBJECT_LIMIT_KILL_ON_JOB_ON_CLOSE);
        Assert.Equal(silentBreakawayOk, NodeSupervisor.JobNative.JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK);
        Assert.Equal(killOnJobClose, NodeSupervisor.DefaultJobLimitFlags & killOnJobClose);
        Assert.Equal(silentBreakawayOk, NodeSupervisor.DefaultJobLimitFlags & silentBreakawayOk);
        Assert.Equal(killOnJobClose | silentBreakawayOk, NodeSupervisor.DefaultJobLimitFlags);
    }

    [Fact]
    public void ResolveNodeExecutablePrefersBundledRuntimeThenFallsBackToPath()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"pi-os-node-test-{Guid.NewGuid():N}");
        try
        {
            Directory.CreateDirectory(tempDir);
            Assert.Equal("node.exe", NodeSupervisor.ResolveNodeExecutable(tempDir));

            var runtimeDir = Path.Combine(tempDir, "runtime");
            Directory.CreateDirectory(runtimeDir);
            var bundledNode = Path.Combine(runtimeDir, "node.exe");
            File.WriteAllText(bundledNode, string.Empty);

            Assert.Equal(bundledNode, NodeSupervisor.ResolveNodeExecutable(tempDir));
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }
}
