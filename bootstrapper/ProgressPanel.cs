using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace UnityLauncherBootstrap
{
    /// <summary>Полоса прогресса с градиентом и неопределённым режимом.</summary>
    internal sealed class ProgressPanel : Panel
    {
        public double Fraction;
        public bool Indeterminate;
        public bool Error;
        public float Offset;

        public ProgressPanel()
        {
            SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw,
                true
            );
            BackColor = BootstrapForm.Hex("#0d1019");
            TabStop = false;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            float w = Math.Max(2, Width - 1);
            float h = Math.Max(2, Height - 1);
            RectangleF track = new RectangleF(0, 0, w, h);

            using (GraphicsPath path = RoundedRect(track, h / 2f))
            using (SolidBrush background = new SolidBrush(Hex("#20263a")))
            {
                g.FillPath(background, path);
                Region oldClip = g.Clip;
                g.SetClip(path, CombineMode.Intersect);

                Color from = Hex(Error ? "#ff5d73" : "#8b6cff");
                Color to = Hex(Error ? "#ffb347" : "#4bd7ff");

                if (Indeterminate)
                {
                    float barWidth = w * 0.32f;
                    float x = (w + barWidth) * Offset - barWidth;
                    RectangleF bar = new RectangleF(x, 0, barWidth, h);
                    using (LinearGradientBrush brush = new LinearGradientBrush(track, from, to, LinearGradientMode.Horizontal))
                    {
                        g.FillRectangle(brush, bar);
                    }
                }
                else if (Fraction > 0)
                {
                    float fill = Math.Max(h, (float)(w * Math.Min(1.0, Fraction)));
                    using (LinearGradientBrush brush = new LinearGradientBrush(track, from, to, LinearGradientMode.Horizontal))
                    {
                        g.FillRectangle(brush, 0, 0, fill, h);
                    }
                }

                g.Clip = oldClip;
                oldClip.Dispose();
            }
        }

        private static Color Hex(string hex)
        {
            return ColorTranslator.FromHtml(hex);
        }

        private static GraphicsPath RoundedRect(RectangleF r, float radius)
        {
            float d = radius * 2f;
            GraphicsPath path = new GraphicsPath();
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }
}
