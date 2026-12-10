#if WAP_PORTABLE
using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Windows.Forms;

internal static class PortableLauncher
{
    public static async Task RunAsync()
    {
        var localData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var appDirectory = Path.Combine(localData, "WiFiAudioProjector");
        var logs = Path.Combine(appDirectory, "logs");
        try
        {
            using var activated = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\WiFiAudioProjector.Activate");
            using var instance = new Mutex(false, @"Local\WiFiAudioProjector.Window", out var firstInstance);
            if (!firstInstance)
            {
                activated.Set();
                return;
            }
            Directory.CreateDirectory(logs);
            using var payload = Assembly.GetExecutingAssembly()
                .GetManifestResourceStream("WiFiAudioProjector.payload.zip")
                ?? throw new InvalidOperationException("The portable build is missing its runtime.");
            var runtime = UnpackRuntime(payload, appDirectory);
            var start = new ProcessStartInfo(Path.Combine(runtime, "node.exe"))
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = runtime,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            start.ArgumentList.Add(Path.Combine(runtime, "project", "apps", "host", "dist", "lightweight.js"));
            start.Environment["WIFI_AUDIO_PORTABLE_EXE"] = Environment.ProcessPath
                ?? throw new InvalidOperationException("Unable to determine the projector executable path.");
            start.Environment["WIFI_AUDIO_LOG_DIR"] = logs;
            start.Environment.Remove("NODE_OPTIONS");
            start.Environment.Remove("NODE_PATH");

            await using var logFile = new FileStream(Path.Combine(logs, "projector.log"), FileMode.Append,
                FileAccess.Write, FileShare.ReadWrite);
            await using var log = new StreamWriter(logFile) { AutoFlush = true };
            using var host = new Process { StartInfo = start };
            var outputLock = new object();
            void WriteLog(object sender, DataReceivedEventArgs line)
            {
                if (line.Data is null) return;
                lock (outputLock) log.WriteLine(line.Data);
            }
            host.OutputDataReceived += WriteLog;
            host.ErrorDataReceived += WriteLog;
            if (!host.Start()) throw new InvalidOperationException("The projector host could not start.");
            host.BeginOutputReadLine();
            host.BeginErrorReadLine();
            bool stoppingHost;
            try
            {
                await ShowWindowAsync(activated, host);
            }
            finally
            {
                stoppingHost = !host.HasExited;
                if (stoppingHost) await StopHostAsync(host);
            }
            if (!stoppingHost && host.ExitCode != 0)
                throw new InvalidOperationException($"The projector stopped with exit code {host.ExitCode}.");
        }
        catch (Exception error)
        {
            try
            {
                Directory.CreateDirectory(logs);
                File.AppendAllText(Path.Combine(logs, "startup-error.log"), $"{DateTimeOffset.Now:O} {error}{Environment.NewLine}");
            }
            catch (Exception logError) when (logError is IOException or UnauthorizedAccessException)
            {
                // The window still reports the error when the log directory is unavailable.
            }
            MessageBoxW(IntPtr.Zero, $"{error.Message}\n\nLogs: {logs}", "WiFi Audio Projector", 0x10);
        }
    }

    private static Task ShowWindowAsync(EventWaitHandle activated, Process host)
    {
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var ui = new Thread(() =>
        {
            try
            {
                Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using var window = new ProjectorWindow(activated, host);
                Application.Run(window);
                finished.TrySetResult();
            }
            catch (Exception error)
            {
                finished.TrySetException(error);
            }
        });
        ui.SetApartmentState(ApartmentState.STA);
        ui.Start();
        return finished.Task;
    }

    private static async Task StopHostAsync(Process host)
    {
        try
        {
            host.StandardInput.Close();
            await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2));
        }
        catch (TimeoutException)
        {
            try
            {
                host.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException) when (host.HasExited)
            {
                return;
            }
            await host.WaitForExitAsync();
        }
    }

    private static string UnpackRuntime(Stream payload, string appDirectory)
    {
        var version = Convert.ToHexString(SHA256.HashData(payload));
        payload.Position = 0;
        var cache = Path.Combine(appDirectory, "runtime");
        var runtime = Path.Combine(cache, version);
        if (Directory.Exists(runtime)) return runtime;

        Directory.CreateDirectory(cache);
        var staging = Path.Combine(cache, Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            using var archive = new ZipArchive(payload, ZipArchiveMode.Read, leaveOpen: true);
            archive.ExtractToDirectory(staging);
            try
            {
                Directory.Move(staging, runtime);
            }
            catch (IOException) when (Directory.Exists(runtime))
            {
                // A second launch published this same payload while extraction ran.
            }
            return runtime;
        }
        finally
        {
            if (Directory.Exists(staging)) Directory.Delete(staging, recursive: true);
        }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int MessageBoxW(IntPtr window, string text, string caption, uint type);
}
#endif
