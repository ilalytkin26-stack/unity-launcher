using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace UnityLauncherBootstrap
{
    internal sealed class ReleaseInfo
    {
        public string Version;
        public string Url;
        public string Sha256;
        public long Size;
        public string Entry;
        public string CatalogUrl;
        public string LocalServerScript;
        public string LocalServerDir;
    }

    /// <summary>Окно загрузчика и вспомогательные операции (UI, настройки, запуск, ярлыки).</summary>
    internal partial class BootstrapForm : Form
    {
        private readonly string baseUrl;
        private readonly Uri baseUri;
        private readonly string installDir;
        private readonly string versionsDir;
        private readonly string downloadsDir;
        private readonly string logPath;
        private readonly string extraArgs;
        private readonly bool noShortcuts;
        private readonly bool noLaunch;
        private readonly HttpClient http;
        private string installedBootstrapPath;
        private CancellationTokenSource cts;
        private bool working;
        private bool completed;
        private float animOffset;
        private readonly System.Windows.Forms.Timer animTimer;

        private Label lblStatus;
        private Label lblDetail;
        private ProgressPanel progress;
        private Button btnPrimary;
        private Button btnSecondary;

        internal BootstrapForm(string[] args)
        {
            baseUrl = ResolveBaseUrl(args);
            Uri parsed;
            if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out parsed) ||
                (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps))
            {
                throw new ArgumentException("Адрес сервера обновлений должен начинаться с http:// или https://");
            }
            baseUri = new Uri(parsed.AbsoluteUri.EndsWith("/") ? parsed.AbsoluteUri : parsed.AbsoluteUri + "/");
            baseUrl = baseUri.AbsoluteUri;

            installDir = ResolveInstallDir(args);
            versionsDir = Path.Combine(installDir, "versions");
            downloadsDir = Path.Combine(installDir, "downloads");
            Directory.CreateDirectory(installDir);
            Directory.CreateDirectory(versionsDir);
            Directory.CreateDirectory(downloadsDir);
            logPath = Path.Combine(installDir, "logs", "bootstrap.log");
            installedBootstrapPath = Path.Combine(installDir, "UnityLauncherBootstrap.exe");

            noShortcuts = HasArg(args, "--no-shortcuts") || Environment.GetEnvironmentVariable("UNITY_LAUNCHER_NO_SHORTCUTS") == "1";
            noLaunch = Environment.GetEnvironmentVariable("UNITY_LAUNCHER_NO_LAUNCH") == "1";
            extraArgs = Environment.GetEnvironmentVariable("UNITY_LAUNCHER_EXTRA_ARGS") ?? "";

            http = new HttpClient();
            http.Timeout = TimeSpan.FromMinutes(20);
            http.DefaultRequestHeaders.UserAgent.ParseAdd("UnityLauncherBootstrap/" + Config.Version);

            BuildUi();

            animTimer = new System.Windows.Forms.Timer();
            animTimer.Interval = 30;
            animTimer.Tick += AnimTimer_Tick;
            animTimer.Start();

            Shown += delegate { BeginBootstrap(); };
            FormClosing += delegate
            {
                if (working && cts != null)
                {
                    try { cts.Cancel(); }
                    catch { }
                }
            };

            Log("Bootstrap started. Version=" + Config.Version + "; BaseUrl=" + baseUrl + "; InstallDir=" + installDir);
        }

        private void BuildUi()
        {
            SuspendLayout();
            Text = "Unity Launcher";
            ClientSize = new Size(560, 292);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            MinimizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Hex("#0d1019");
            ForeColor = Hex("#f2f4fa");
            Font = new Font("Segoe UI", 9.5f);
            AutoScaleMode = AutoScaleMode.None;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { }

            Label title = new Label();
            title.Text = "UNITY LAUNCHER";
            title.Font = new Font("Segoe UI", 17f, FontStyle.Bold);
            title.ForeColor = Color.White;
            title.AutoSize = true;
            title.Location = new Point(34, 26);
            Controls.Add(title);

            Label subtitle = new Label();
            subtitle.Text = "Загрузчик и автообновление лаунчера";
            subtitle.ForeColor = Hex("#8b93aa");
            subtitle.AutoSize = true;
            subtitle.Location = new Point(36, 63);
            Controls.Add(subtitle);

            lblStatus = new Label();
            lblStatus.Text = "Проверяю обновления…";
            lblStatus.Font = new Font("Segoe UI", 11.5f, FontStyle.Bold);
            lblStatus.ForeColor = Color.White;
            lblStatus.AutoEllipsis = true;
            lblStatus.Location = new Point(34, 108);
            lblStatus.Size = new Size(492, 28);
            Controls.Add(lblStatus);

            progress = new ProgressPanel();
            progress.Location = new Point(34, 142);
            progress.Size = new Size(492, 10);
            progress.Indeterminate = true;
            Controls.Add(progress);

            lblDetail = new Label();
            lblDetail.Text = baseUrl;
            lblDetail.ForeColor = Hex("#8b93aa");
            lblDetail.AutoEllipsis = true;
            lblDetail.Location = new Point(34, 162);
            lblDetail.Size = new Size(492, 46);
            Controls.Add(lblDetail);

            Label version = new Label();
            version.Text = "Загрузчик v" + Config.Version;
            version.ForeColor = Hex("#5c6580");
            version.Font = new Font("Segoe UI", 8.5f);
            version.AutoSize = true;
            version.Location = new Point(36, 249);
            Controls.Add(version);

            btnPrimary = MakeButton("Повторить", Hex("#7a5cff"), Color.White);
            btnPrimary.Location = new Point(268, 238);
            btnPrimary.Visible = false;
            btnPrimary.Click += delegate { BeginBootstrap(); };
            Controls.Add(btnPrimary);

            btnSecondary = MakeButton("Отмена", Hex("#242b3d"), Hex("#d7dcec"));
            btnSecondary.Location = new Point(404, 238);
            btnSecondary.Click += delegate
            {
                if (working) CancelWork();
                else Close();
            };
            Controls.Add(btnSecondary);

            ResumeLayout(false);
        }

        private static Button MakeButton(string text, Color back, Color fore)
        {
            Button button = new Button();
            button.Text = text;
            button.Size = new Size(128, 36);
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderSize = 0;
            button.BackColor = back;
            button.ForeColor = fore;
            button.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            button.Cursor = Cursors.Hand;
            button.TabStop = true;
            return button;
        }

        private void AnimTimer_Tick(object sender, EventArgs e)
        {
            animOffset += 0.02f;
            if (animOffset > 1f) animOffset -= 1f;
            progress.Offset = animOffset;
            if (progress.Indeterminate) progress.Invalidate();
        }

        private void UpdateProgress(string status, string detail, bool indeterminate, double fraction)
        {
            if (status != null) lblStatus.Text = status;
            if (detail != null) lblDetail.Text = detail;
            progress.Error = false;
            progress.Indeterminate = indeterminate;
            progress.Fraction = fraction;
            progress.Invalidate();
        }

        private void CancelWork()
        {
            if (cts != null)
            {
                try { cts.Cancel(); }
                catch { }
            }
            btnSecondary.Enabled = false;
            lblStatus.Text = "Отменяю…";
        }

        private void ShowResult(string status, string detail, bool error, bool canRetry)
        {
            lblStatus.Text = status;
            lblDetail.Text = detail;
            progress.Indeterminate = false;
            progress.Fraction = 0;
            progress.Error = error;
            progress.Invalidate();
            btnPrimary.Visible = canRetry;
            btnPrimary.Text = "Повторить";
            btnPrimary.Enabled = true;
            btnSecondary.Visible = true;
            btnSecondary.Text = "Закрыть";
            btnSecondary.Enabled = true;
            if (canRetry) btnPrimary.Focus();
        }

        private void Log(string message)
        {
            try
            {
                string dir = Path.GetDirectoryName(logPath);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, new UTF8Encoding(false));
            }
            catch
            {
                // Лог не должен мешать запуску.
            }
        }

        internal static Color Hex(string hex)
        {
            return ColorTranslator.FromHtml(hex);
        }

        internal static string ResolveInstallDir(string[] args)
        {
            string dir = GetArg(args, "--install-dir=");
            if (string.IsNullOrEmpty(dir)) dir = Environment.GetEnvironmentVariable("UNITY_LAUNCHER_INSTALL_DIR");
            if (string.IsNullOrEmpty(dir))
            {
                dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "UnityLauncher");
            }
            return Path.GetFullPath(dir);
        }

        private static string ResolveBaseUrl(string[] args)
        {
            string url = GetArg(args, "--base-url=");
            if (string.IsNullOrEmpty(url)) url = Environment.GetEnvironmentVariable("UNITY_LAUNCHER_BASE_URL");
            if (string.IsNullOrEmpty(url)) url = Config.BaseUrl;
            if (!url.EndsWith("/")) url += "/";
            return url;
        }

        internal static string GetArg(string[] args, string prefix)
        {
            if (args == null) return null;
            foreach (string arg in args)
            {
                if (arg != null && arg.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return arg.Substring(prefix.Length);
            }
            return null;
        }

        private static bool HasArg(string[] args, string name)
        {
            if (args == null) return false;
            foreach (string arg in args)
            {
                if (string.Equals(arg, name, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private string EnsureSelfInstalled()
        {
            try
            {
                string current = Path.GetFullPath(Application.ExecutablePath);
                string target = Path.Combine(installDir, "UnityLauncherBootstrap.exe");
                if (!string.Equals(current, target, StringComparison.OrdinalIgnoreCase))
                {
                    Directory.CreateDirectory(installDir);
                    File.Copy(current, target, true);
                    Log("Copied bootstrapper to " + target);
                }
                if (File.Exists(target)) installedBootstrapPath = target;
                else installedBootstrapPath = current;
            }
            catch (Exception ex)
            {
                Log("Self-copy failed: " + ex.Message);
                installedBootstrapPath = Path.GetFullPath(Application.ExecutablePath);
            }
            return installedBootstrapPath;
        }

        private void SaveConfig(ReleaseInfo rel)
        {
            try
            {
                // Всегда сохраняем привязку к локальному серверу и локальный адрес каталога,
                // даже если конфиг перезаписывается при онлайн-обновлении через туннель.
                string existingPath = Path.Combine(installDir, "config.json");
                if (File.Exists(existingPath))
                {
                    try
                    {
                        Dictionary<string, object> old = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(existingPath));
                        if (string.IsNullOrEmpty(rel.LocalServerScript)) rel.LocalServerScript = GetString(old, "localServerScript", "");
                        if (string.IsNullOrEmpty(rel.LocalServerDir)) rel.LocalServerDir = GetString(old, "localServerDir", "");
                        if (!string.IsNullOrEmpty(rel.LocalServerScript))
                        {
                            string oldCatalog = GetString(old, "catalogUrl", "");
                            if (!string.IsNullOrEmpty(oldCatalog)) rel.CatalogUrl = oldCatalog;
                        }
                    }
                    catch { }
                }
                Dictionary<string, object> data = new Dictionary<string, object>();
                data["launcherVersion"] = rel.Version;
                data["entry"] = rel.Entry;
                data["catalogUrl"] = rel.CatalogUrl;
                data["baseUrl"] = baseUrl;
                if (!string.IsNullOrEmpty(rel.LocalServerScript)) data["localServerScript"] = rel.LocalServerScript;
                if (!string.IsNullOrEmpty(rel.LocalServerDir)) data["localServerDir"] = rel.LocalServerDir;
                data["updatedAt"] = DateTime.UtcNow.ToString("o");
                File.WriteAllText(
                    Path.Combine(installDir, "config.json"),
                    new JavaScriptSerializer().Serialize(data),
                    new UTF8Encoding(false)
                );
            }
            catch (Exception ex)
            {
                Log("SaveConfig failed: " + ex.Message);
            }
        }

        private ReleaseInfo ReadSavedConfig()
        {
            try
            {
                string path = Path.Combine(installDir, "config.json");
                if (!File.Exists(path)) return null;
                Dictionary<string, object> root = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(path));
                string version = GetString(root, "launcherVersion", "");
                string entry = GetString(root, "entry", "Unity Launcher.exe");
                string catalogUrl = GetString(root, "catalogUrl", "");
                if (!IsSafeVersion(version) || entry.Length == 0) return null;
                entry = entry.Replace('\\', '/').TrimStart('/');
                if (entry.Length == 0 || entry.Contains("..")) return null;
                if (catalogUrl.Length == 0) catalogUrl = new Uri(baseUri, "catalog.json").AbsoluteUri;
                return new ReleaseInfo
                {
                    Version = version,
                    Entry = entry,
                    CatalogUrl = catalogUrl,
                    Url = "",
                    Sha256 = "",
                    Size = 0,
                    LocalServerScript = GetString(root, "localServerScript", ""),
                    LocalServerDir = GetString(root, "localServerDir", ""),
                };
            }
            catch
            {
                return null;
            }
        }

        private void EnsureShortcuts(string entryPath)
        {
            if (noShortcuts) return;
            string target = installedBootstrapPath;
            if (string.IsNullOrEmpty(target) || !File.Exists(target)) target = Path.GetFullPath(Application.ExecutablePath);
            string workDir = Path.GetDirectoryName(target);
            string icon = File.Exists(entryPath) ? entryPath + ",0" : target + ",0";
            try
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                if (!string.IsNullOrEmpty(desktop))
                {
                    CreateShortcut(Path.Combine(desktop, "Unity Launcher.lnk"), target, workDir, "Unity Launcher — игры и обновления", icon);
                }
            }
            catch (Exception ex) { Log("Desktop shortcut failed: " + ex.Message); }
            try
            {
                string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                if (!string.IsNullOrEmpty(programs))
                {
                    CreateShortcut(Path.Combine(programs, "Unity Launcher.lnk"), target, workDir, "Unity Launcher — игры и обновления", icon);
                }
            }
            catch (Exception ex) { Log("Start menu shortcut failed: " + ex.Message); }
        }

        private static void CreateShortcut(string lnkPath, string target, string workDir, string description, string iconLocation)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            object shell = Activator.CreateInstance(shellType);
            object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type shortcutType = shortcut.GetType();
            shortcutType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { target });
            shortcutType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workDir });
            shortcutType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { description });
            shortcutType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconLocation });
            shortcutType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
        }

        private void Launch(ReleaseInfo rel)
        {
            string versionDir = Path.Combine(versionsDir, rel.Version);
            string exePath = Path.Combine(versionDir, rel.Entry.Replace('/', Path.DirectorySeparatorChar));
            if (noLaunch)
            {
                completed = true;
                Log("No-launch mode, launcher path: " + exePath);
                return;
            }
            string args = "--catalog-url=\"" + rel.CatalogUrl + "\"";
            if (!string.IsNullOrEmpty(extraArgs)) args += " " + extraArgs;
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = exePath;
            info.Arguments = args;
            info.WorkingDirectory = versionDir;
            info.UseShellExecute = false;
            Process.Start(info);
            Log("Launched " + exePath + " " + args);
            completed = true;
        }
    }
}
