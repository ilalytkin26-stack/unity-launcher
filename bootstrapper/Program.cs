using System;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Net;

namespace UnityLauncherBootstrap
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
                ServicePointManager.Expect100Continue = false;
            }
            catch
            {
                // На старых системах оставляем настройки по умолчанию.
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string installDir = BootstrapForm.ResolveInstallDir(args);
            string mutexName = "UnityLauncherBootstrap_" + HashString(installDir.ToLowerInvariant()).Substring(0, 16);
            bool createdNew;
            using (Mutex mutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew) return;
                Application.Run(new BootstrapForm(args));
            }
        }

        private static string HashString(string value)
        {
            using (SHA1 sha = SHA1.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
                StringBuilder sb = new StringBuilder();
                foreach (byte b in hash) sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }
    }
}
