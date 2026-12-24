using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace UnityLauncherBootstrap
{
    /// <summary>Основной сценарий: проверить обновление, скачать, установить и запустить лаунчер.</summary>
    internal partial class BootstrapForm
    {
        private async void BeginBootstrap()
        {
            if (working) return;
            working = true;
            completed = false;
            btnPrimary.Visible = false;
            btnSecondary.Visible = true;
            btnSecondary.Text = "Отмена";
            btnSecondary.Enabled = true;
            if (cts != null) cts.Dispose();
            cts = new CancellationTokenSource();
            CancellationToken token = cts.Token;

            UpdateProgress("Проверяю обновления…", baseUrl, true, 0);
            try
            {
                await RunAsync(token);
                if (completed)
                {
                    Close();
                    return;
                }
            }
            catch (OperationCanceledException)
            {
                if (token.IsCancellationRequested)
                {
                    Log("Cancelled by user");
                    ShowResult("Загрузка отменена", "Можно повторить в любой момент — загрузка начнётся заново.", true, true);
                }
                else
                {
                    ShowResult("Не удалось запустить лаунчер", "Сервер не ответил вовремя. Проверьте соединение и нажмите «Повторить».", true, true);
                }
            }
            catch (Exception ex)
            {
                Log("ERROR: " + ex);
                ShowResult("Не удалось запустить лаунчер", ex.Message, true, true);
            }
            finally
            {
                working = false;
            }
        }

        private async Task RunAsync(CancellationToken token)
        {
            await Task.Run(new Action(delegate { EnsureSelfInstalled(); }));
            token.ThrowIfCancellationRequested();

            // Режим своего ПК: если в конфиге сохранён локальный сервер, поднимаем его заранее —
            // даже когда релиз успешно проверяется через GitHub Pages.
            ReleaseInfo preSaved = ReadSavedConfig();
            if (preSaved != null && !string.IsNullOrEmpty(preSaved.LocalServerScript))
            {
                if (TryStartLocalServer(preSaved)) await Task.Delay(900);
            }

            ReleaseInfo rel = null;
            Exception fetchError = null;
            try
            {
                rel = await FetchReleaseAsync(token);
            }
            catch (Exception ex)
            {
                if (token.IsCancellationRequested) throw new OperationCanceledException(token);
                fetchError = ex;
            }

            if (fetchError != null)
            {
                ReleaseInfo saved = ReadSavedConfig();
                string savedDir = null;
                string savedExe = null;
                if (saved != null)
                {
                    savedDir = Path.Combine(versionsDir, saved.Version);
                    savedExe = Path.Combine(savedDir, saved.Entry.Replace('/', Path.DirectorySeparatorChar));
                }

                // Если известен скрипт локального сервера, пробуем поднять его и работать онлайн (даже если публичный URL идёт через туннель).
                if (saved != null && File.Exists(savedExe) && TryStartLocalServer(saved))
                {
                    await Task.Delay(1200);
                    try
                    {
                        rel = await FetchReleaseAsync(token);
                        fetchError = null;
                    }
                    catch (Exception retryEx)
                    {
                        if (token.IsCancellationRequested) throw new OperationCanceledException(token);
                        fetchError = retryEx;
                    }
                }

                // Если сервер подняли локально, сохраняем путь к нему в конфиге, чтобы автозапуск работал и после перезагрузки.
                if (rel != null && saved != null)
                {
                    if (string.IsNullOrEmpty(rel.LocalServerScript)) rel.LocalServerScript = saved.LocalServerScript;
                    if (string.IsNullOrEmpty(rel.LocalServerDir)) rel.LocalServerDir = saved.LocalServerDir;
                    // На своём ПК с локальным сервером каталог берём напрямую с localhost — быстрее и не зависит от туннеля.
                    if (!string.IsNullOrEmpty(saved.LocalServerScript) && !string.IsNullOrEmpty(saved.CatalogUrl)) rel.CatalogUrl = saved.CatalogUrl;
                }

                if (fetchError != null && saved != null && File.Exists(savedExe))
                {
                    Log("Update check failed (" + fetchError.Message + "). Launching installed version " + saved.Version);
                    UpdateProgress("Сервер обновлений недоступен", "Запускаю установленную версию v" + saved.Version + "…", false, 1);
                    EnsureShortcuts(savedExe);
                    await Task.Delay(350);
                    Launch(saved);
                    return;
                }

                if (fetchError != null)
                {
                    string localBundle = FindLocalBundle();
                    if (localBundle != null)
                    {
                        string localVersion = IsSafeVersion(Config.Version) ? Config.Version : "local";
                        string localVersionDir = Path.Combine(versionsDir, localVersion);
                        string localExe = Path.Combine(localVersionDir, "Unity Launcher.exe");
                        UpdateProgress("Сервер обновлений недоступен", "Устанавливаю локальную сборку лаунчера…", true, 0);
                        string bundle = localBundle;
                        await Task.Run(new Action(delegate { InstallLocalBundle(bundle, localVersionDir, localExe); }));
                        ReleaseInfo localRel = BuildLocalRelease(localBundle, localVersion);
                        SaveConfig(localRel);
                        EnsureShortcuts(localExe);
                        CleanupOldVersions(localVersion);
                        Log("Using local launcher bundle " + localBundle + " (" + fetchError.Message + ")");
                        UpdateProgress("Запускаю локальную версию", "Unity Launcher " + localVersion + " · сервер обновлений пока не запущен", false, 1);
                        await Task.Delay(350);
                        Launch(localRel);
                        return;
                    }
                    throw fetchError;
                }
            }
            token.ThrowIfCancellationRequested();

            string versionDir = Path.Combine(versionsDir, rel.Version);
            string entryPath = Path.Combine(versionDir, rel.Entry.Replace('/', Path.DirectorySeparatorChar));
            if (!IsUnder(versionDir, entryPath))
            {
                throw new Exception("В release.json указан некорректный путь запуска лаунчера.");
            }

            if (File.Exists(entryPath))
            {
                Log("Launcher " + rel.Version + " is already installed");
                SaveConfig(rel);
                EnsureShortcuts(entryPath);
                UpdateProgress("Лаунчер актуален", "Версия " + rel.Version + " · запускаю…", false, 1);
                await Task.Delay(150);
                Launch(rel);
                return;
            }

            await InstallReleaseAsync(rel, versionDir, entryPath, token);
            SaveConfig(rel);
            EnsureShortcuts(entryPath);
            CleanupOldVersions(rel.Version);
            UpdateProgress("Готово", "Unity Launcher v" + rel.Version + " установлен · запускаю…", false, 1);
            await Task.Delay(350);
            Launch(rel);
        }

        private async Task<ReleaseInfo> FetchReleaseAsync(CancellationToken token)
        {
            string url = new Uri(baseUri, "release.json").AbsoluteUri + "?t=" + DateTime.UtcNow.Ticks.ToString();
            using (HttpRequestMessage request = new HttpRequestMessage(HttpMethod.Get, url))
            {
                request.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true, NoStore = true };
                HttpResponseMessage response;
                try
                {
                    response = await http.SendAsync(request, HttpCompletionOption.ResponseContentRead, token);
                }
                catch (OperationCanceledException)
                {
                    if (token.IsCancellationRequested) throw;
                    if (baseUri.IsLoopback) throw new Exception("Это локальная сборка для ПК разработчика: сервер 127.0.0.1:8765 не отвечает. Запустите start-catalog-server.bat или скачайте публичный загрузчик со страницы GitHub Pages.");
                    throw new Exception("Сервер обновлений не ответил вовремя. Проверьте интернет и нажмите «Повторить».");
                }
                catch (Exception ex)
                {
                    if (token.IsCancellationRequested) throw new OperationCanceledException(token);
                    if (baseUri.IsLoopback) throw new Exception("Это локальная сборка для ПК разработчика: сервер 127.0.0.1:8765 не запущен. Запустите start-catalog-server.bat или скачайте публичный загрузчик со страницы GitHub Pages. (" + ex.Message + ")");
                    throw new Exception("Сервер обновлений недоступен. Проверьте интернет и нажмите «Повторить». (" + ex.Message + ")");
                }

                using (response)
                {
                    if (!response.IsSuccessStatusCode)
                    {
                        throw new Exception("Сервер обновлений вернул ошибку " + (int)response.StatusCode + " при запросе release.json. Попробуйте позже.");
                    }
                    string json = await response.Content.ReadAsStringAsync();
                    return ParseRelease(json);
                }
            }
        }

        private static bool IsLocalPortOpen(int port)
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult ar = client.BeginConnect("127.0.0.1", port, null, null);
                    bool completed = ar.AsyncWaitHandle.WaitOne(350, false);
                    if (!completed) return false;
                    client.EndConnect(ar);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private bool TryStartLocalServer(ReleaseInfo saved)
        {
            try
            {
                if (saved == null || string.IsNullOrEmpty(saved.LocalServerScript) || !File.Exists(saved.LocalServerScript)) return false;
                int port = 8765;
                try
                {
                    Uri catalogUri;
                    if (Uri.TryCreate(saved.CatalogUrl, UriKind.Absolute, out catalogUri)) port = catalogUri.Port;
                }
                catch { }
                // Сервер уже запущен (например, ярлыком или вручную) — второй экземпляр не нужен.
                if (IsLocalPortOpen(port)) return false;
                string workDir = !string.IsNullOrEmpty(saved.LocalServerDir) && Directory.Exists(saved.LocalServerDir)
                    ? saved.LocalServerDir
                    : Path.GetDirectoryName(saved.LocalServerScript);
                ProcessStartInfo info = new ProcessStartInfo();
                info.FileName = "node";
                info.Arguments = "\"" + saved.LocalServerScript + "\"";
                info.WorkingDirectory = workDir;
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(info);
                Log("Started local catalog server: " + saved.LocalServerScript);
                return true;
            }
            catch (Exception ex)
            {
                Log("Local server start failed: " + ex.Message);
                return false;
            }
        }

        private static string FindLocalBundle()
        {
            try
            {
                string exeDir = Path.GetDirectoryName(Path.GetFullPath(Application.ExecutablePath));
                string[] candidates = new string[]
                {
                    Path.Combine(exeDir, "win-unpacked"),
                    Path.Combine(exeDir, "dist", "win-unpacked"),
                    exeDir
                };
                foreach (string dir in candidates)
                {
                    if (dir != null &&
                        File.Exists(Path.Combine(dir, "Unity Launcher.exe")) &&
                        Directory.Exists(Path.Combine(dir, "resources")))
                    {
                        return dir;
                    }
                }
            }
            catch { }
            return null;
        }

        private static void InstallLocalBundle(string bundleDir, string versionDir, string entryPath)
        {
            if (File.Exists(entryPath)) return;
            if (Directory.Exists(versionDir)) Directory.Delete(versionDir, true);
            string temp = versionDir + ".tmp-" + Guid.NewGuid().ToString("N");
            try
            {
                CopyDirectory(bundleDir, temp);
                Directory.Move(temp, versionDir);
            }
            catch
            {
                try { if (Directory.Exists(temp)) Directory.Delete(temp, true); }
                catch { }
                throw;
            }
        }

        private static void CopyDirectory(string sourceDir, string destDir)
        {
            Directory.CreateDirectory(destDir);
            string src = Path.GetFullPath(sourceDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            foreach (string dir in Directory.GetDirectories(src, "*", SearchOption.AllDirectories))
            {
                string rel = dir.Substring(src.Length).TrimStart(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                Directory.CreateDirectory(Path.Combine(destDir, rel));
            }
            foreach (string file in Directory.GetFiles(src, "*", SearchOption.AllDirectories))
            {
                string rel = file.Substring(src.Length).TrimStart(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string target = Path.Combine(destDir, rel);
                Directory.CreateDirectory(Path.GetDirectoryName(target));
                File.Copy(file, target, true);
            }
        }

        private ReleaseInfo BuildLocalRelease(string localDir, string version)
        {
            ReleaseInfo info = new ReleaseInfo();
            info.Version = version;
            info.Entry = "Unity Launcher.exe";
            info.Url = "";
            info.Sha256 = "";
            info.Size = 0;
            info.CatalogUrl = new Uri(baseUri, "catalog.json").AbsoluteUri;
            try
            {
                string trimmed = Path.GetFullPath(localDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string root1 = Path.GetDirectoryName(Path.GetDirectoryName(trimmed));
                string[] roots = new string[] { root1, trimmed };
                foreach (string root in roots)
                {
                    if (string.IsNullOrEmpty(root)) continue;
                    string script = Path.Combine(root, "tools", "serve-catalog.js");
                    if (File.Exists(script) && Directory.Exists(Path.Combine(root, "catalog-server")))
                    {
                        info.LocalServerScript = script;
                        info.LocalServerDir = root;
                        string port = Environment.GetEnvironmentVariable("PORT");
                        if (string.IsNullOrEmpty(port)) port = "8765";
                        info.CatalogUrl = "http://127.0.0.1:" + port + "/catalog.json";
                        break;
                    }
                }
            }
            catch { }
            return info;
        }

        private ReleaseInfo ParseRelease(string json)
        {
            Dictionary<string, object> root;
            try
            {
                root = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
            }
            catch (Exception ex)
            {
                throw new Exception("Сервер вернул некорректный release.json: " + ex.Message);
            }
            if (root == null) throw new Exception("Сервер вернул пустой release.json.");
            Dictionary<string, object> launcher = GetDict(root, "launcher");
            if (launcher == null) throw new Exception("В release.json нет раздела launcher.");

            string version = GetString(launcher, "version", "").Trim();
            string urlText = GetString(launcher, "url", "").Trim();
            string sha = GetString(launcher, "sha256", "").Trim().ToLowerInvariant();
            string entry = GetString(launcher, "entry", "Unity Launcher.exe").Replace('\\', '/').Trim();
            while (entry.StartsWith("/")) entry = entry.Substring(1);

            if (version.Length == 0 || urlText.Length == 0) throw new Exception("В release.json не указаны версия или ссылка на лаунчер.");
            if (!IsSafeVersion(version)) throw new Exception("В release.json указана некорректная версия лаунчера.");
            if (sha.Length != 64 || !IsHex(sha)) throw new Exception("В release.json не указана корректная контрольная сумма SHA-256.");
            if (entry.Length == 0 || entry.Contains("..") || entry.Contains(":")) throw new Exception("В release.json указан некорректный путь запуска.");

            Uri parsed;
            if (!Uri.TryCreate(baseUri, urlText, out parsed) ||
                (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps))
            {
                throw new Exception("В release.json указана некорректная ссылка на архив лаунчера.");
            }

            string catalogText = GetString(root, "catalog", "catalog.json").Trim();
            Uri catalogUri;
            if (!Uri.TryCreate(baseUri, catalogText, out catalogUri) ||
                (catalogUri.Scheme != Uri.UriSchemeHttp && catalogUri.Scheme != Uri.UriSchemeHttps))
            {
                throw new Exception("В release.json указана некорректная ссылка на каталог игр.");
            }

            ReleaseInfo info = new ReleaseInfo();
            info.Version = version;
            info.Url = parsed.AbsoluteUri;
            info.Sha256 = sha;
            info.Size = GetLong(launcher, "size", 0);
            info.Entry = entry;
            info.CatalogUrl = catalogUri.AbsoluteUri;
            return info;
        }

        private async Task<HttpResponseMessage> SendDownloadAsync(HttpRequestMessage request, CancellationToken token)
        {
            try
            {
                return await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
            }
            catch (OperationCanceledException)
            {
                if (token.IsCancellationRequested) throw;
                throw new Exception("Сервер не ответил вовремя при скачивании лаунчера. Нажмите «Повторить».");
            }
            catch (Exception ex)
            {
                if (token.IsCancellationRequested) throw new OperationCanceledException(token);
                throw new Exception("Не удалось скачать лаунчер: " + ex.Message);
            }
        }

        private async Task InstallReleaseAsync(ReleaseInfo rel, string versionDir, string entryPath, CancellationToken token)
        {
            Directory.CreateDirectory(downloadsDir);
            Directory.CreateDirectory(versionsDir);

            string fileName = "launcher-" + rel.Version + ".zip";
            try
            {
                string fromUrl = Path.GetFileName(new Uri(rel.Url).AbsolutePath);
                if (!string.IsNullOrEmpty(fromUrl)) fileName = fromUrl;
            }
            catch { }
            fileName = SanitizeFileName(fileName);
            string partPath = Path.Combine(downloadsDir, fileName + ".part");
            try { if (File.Exists(partPath)) File.Delete(partPath); }
            catch { }

            Log("Downloading " + rel.Url);
            using (HttpRequestMessage request = new HttpRequestMessage(HttpMethod.Get, rel.Url))
            using (HttpResponseMessage response = await SendDownloadAsync(request, token))
            {
                if (!response.IsSuccessStatusCode)
                {
                    throw new Exception("Не удалось скачать лаунчер: сервер вернул ошибку " + (int)response.StatusCode + ".");
                }
                long contentLength = response.Content.Headers.ContentLength.HasValue ? response.Content.Headers.ContentLength.Value : 0;
                if (contentLength > 0 && rel.Size > 0 && contentLength != rel.Size)
                {
                    throw new Exception("Размер архива на сервере не совпадает с release.json. Попробуйте позже.");
                }
                long total = contentLength > 0 ? contentLength : rel.Size;
                bool unknownTotal = total <= 0;

                using (Stream input = await response.Content.ReadAsStreamAsync())
                using (FileStream output = new FileStream(partPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536, true))
                {
                    byte[] buffer = new byte[65536];
                    long received = 0;
                    Stopwatch watch = Stopwatch.StartNew();
                    while (true)
                    {
                        token.ThrowIfCancellationRequested();
                        int read = await input.ReadAsync(buffer, 0, buffer.Length, token);
                        if (read <= 0) break;
                        await output.WriteAsync(buffer, 0, read, token);
                        received += read;
                        if (watch.ElapsedMilliseconds >= 60 || (!unknownTotal && received >= total))
                        {
                            watch.Restart();
                            double fraction = unknownTotal ? 0 : Math.Min(1.0, (double)received / total);
                            string detail = FormatBytes(received);
                            if (!unknownTotal)
                            {
                                detail += " из " + FormatBytes(total) + " · " + ((int)(fraction * 100)) + "%";
                            }
                            UpdateProgress("Скачиваю лаунчер v" + rel.Version + "…", detail, unknownTotal, fraction);
                        }
                    }
                    await output.FlushAsync();
                    if (rel.Size > 0 && received != rel.Size)
                    {
                        throw new Exception("Загрузка прервалась: получено " + FormatBytes(received) + " из " + FormatBytes(rel.Size) + ". Нажмите «Повторить».");
                    }
                }
            }
            token.ThrowIfCancellationRequested();

            UpdateProgress("Проверяю целостность…", "Сверяю контрольную сумму SHA-256", true, 0);
            string actualSha = await Task.Run(() => ComputeSha256(partPath));
            if (!string.Equals(actualSha, rel.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                try { File.Delete(partPath); }
                catch { }
                throw new Exception("Контрольная сумма скачанного лаунчера не совпала. Файл удалён — нажмите «Повторить», чтобы скачать заново.");
            }

            UpdateProgress("Устанавливаю лаунчер…", "Распаковываю файлы версии " + rel.Version, true, 0);
            string tempDir = Path.Combine(versionsDir, ".tmp-" + Guid.NewGuid().ToString("N"));
            try
            {
                await Task.Run(() => ExtractZipSafe(partPath, tempDir));
                token.ThrowIfCancellationRequested();
                string tempEntry = Path.Combine(tempDir, rel.Entry.Replace('/', Path.DirectorySeparatorChar));
                if (!File.Exists(tempEntry))
                {
                    throw new Exception("В архиве лаунчера не найден «" + rel.Entry + "». Опубликуйте релиз заново.");
                }
                if (Directory.Exists(versionDir)) Directory.Delete(versionDir, true);
                Directory.Move(tempDir, versionDir);
            }
            catch
            {
                try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true); }
                catch { }
                throw;
            }
            try { File.Delete(partPath); }
            catch { }
            Log("Installed launcher " + rel.Version + " to " + versionDir);
        }

        private void CleanupOldVersions(string keepVersion)
        {
            try
            {
                foreach (string dir in Directory.GetDirectories(versionsDir))
                {
                    string name = Path.GetFileName(dir);
                    if (string.Equals(name, keepVersion, StringComparison.OrdinalIgnoreCase)) continue;
                    try
                    {
                        Directory.Delete(dir, true);
                        Log("Removed old version " + name);
                    }
                    catch (Exception ex)
                    {
                        Log("Old version cleanup skipped (" + name + "): " + ex.Message);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("Cleanup failed: " + ex.Message);
            }
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> source, string key)
        {
            object value;
            if (source != null && source.TryGetValue(key, out value)) return value as Dictionary<string, object>;
            return null;
        }

        private static string GetString(Dictionary<string, object> source, string key, string fallback)
        {
            object value;
            if (source != null && source.TryGetValue(key, out value) && value != null) return Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture);
            return fallback;
        }

        private static long GetLong(Dictionary<string, object> source, string key, long fallback)
        {
            object value;
            if (source != null && source.TryGetValue(key, out value) && value != null)
            {
                try { return Convert.ToInt64(value, System.Globalization.CultureInfo.InvariantCulture); }
                catch { }
            }
            return fallback;
        }

        private static string ComputeSha256(string path)
        {
            using (SHA256 sha = SHA256.Create())
            using (FileStream stream = File.OpenRead(path))
            {
                byte[] hash = sha.ComputeHash(stream);
                System.Text.StringBuilder sb = new System.Text.StringBuilder();
                foreach (byte b in hash) sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }

        private static void ExtractZipSafe(string zipPath, string destDir)
        {
            string root = Path.GetFullPath(destDir);
            string prefix = root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
            Directory.CreateDirectory(root);
            using (ZipArchive archive = ZipFile.OpenRead(zipPath))
            {
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    string relative = entry.FullName.Replace('\\', '/');
                    if (relative.Length == 0) continue;
                    if (relative.StartsWith("/") || relative.Contains(":"))
                    {
                        throw new Exception("Архив лаунчера содержит недопустимый путь: " + entry.FullName);
                    }
                    string dest = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
                    if (!dest.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && !string.Equals(dest, root, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new Exception("Архив лаунчера содержит недопустимый путь: " + entry.FullName);
                    }
                    if (relative.EndsWith("/"))
                    {
                        Directory.CreateDirectory(dest);
                        continue;
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    entry.ExtractToFile(dest, true);
                }
            }
        }

        private static bool IsUnder(string parent, string child)
        {
            string root = Path.GetFullPath(parent);
            string prefix = root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
            string full = Path.GetFullPath(child);
            return full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsSafeVersion(string version)
        {
            if (string.IsNullOrEmpty(version) || version.Length > 40) return false;
            if (!char.IsLetterOrDigit(version[0])) return false;
            if (version.Contains("..")) return false;
            foreach (char c in version)
            {
                if (!(char.IsLetterOrDigit(c) || c == '.' || c == '-' || c == '_')) return false;
            }
            return true;
        }

        private static bool IsHex(string value)
        {
            foreach (char c in value)
            {
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!ok) return false;
            }
            return true;
        }

        private static string SanitizeFileName(string name)
        {
            foreach (char c in Path.GetInvalidFileNameChars()) name = name.Replace(c, '_');
            name = Path.GetFileName(name);
            if (string.IsNullOrEmpty(name)) name = "launcher.zip";
            return name;
        }

        private static string FormatBytes(long bytes)
        {
            if (bytes < 1024) return bytes.ToString() + " Б";
            double kb = bytes / 1024.0;
            if (kb < 1024) return kb.ToString("0.#") + " КБ";
            double mb = kb / 1024.0;
            if (mb < 1024) return mb.ToString("0.0") + " МБ";
            return (mb / 1024.0).ToString("0.00") + " ГБ";
        }
    }
}
