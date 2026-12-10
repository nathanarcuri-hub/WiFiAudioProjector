#if WAP_PORTABLE
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Net.Http.Json;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Forms;

internal sealed class ProjectorWindow : Form
{
    // Match the paired receiver's palette while honoring Windows High Contrast.
    private static readonly bool UseReceiverColors = !SystemInformation.HighContrast;
    private static readonly Color Background = Color.FromArgb(5, 5, 5);
    private static readonly Color Surface = Color.FromArgb(28, 28, 28);
    private static readonly Color SettingsSurface = Color.FromArgb(18, 18, 21);
    private static readonly Color SettingsOutline = Color.FromArgb(43, 40, 49);
    private static readonly Color TextColor = Color.FromArgb(244, 246, 246);
    private static readonly Color Muted = Color.FromArgb(152, 157, 163);
    private static readonly Color Green = Color.FromArgb(67, 184, 0);
    private static readonly Color NotReady = Color.FromArgb(255, 86, 99);
    private static readonly Color Purple = Color.FromArgb(106, 0, 156);
    private static readonly Color GearColor = Color.FromArgb(197, 138, 240);
    private static readonly Color StopColor = Color.FromArgb(177, 12, 73);
    private static readonly Color StopText = Color.FromArgb(255, 151, 184);
    private static readonly Color FrameBorder = Color.FromArgb(53, 34, 62);
    private static readonly Uri CoffeeUrl = new("https://buymeacoffee.com/nathanarcuri");
    private const int ContentWidth = 332;
    private const int ContentHeight = 416;
    private const int SettingsWidth = ContentWidth - 28;
    private readonly HttpClient client = new()
    {
        BaseAddress = new Uri("http://127.0.0.1:39395/"),
        Timeout = TimeSpan.FromSeconds(3)
    };
    private readonly Process host;
    private readonly EventWaitHandle activated;
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 1500 };
    private readonly ToolTip qrTips = new();
    private readonly Icon appIcon = LoadAppIcon(SystemInformation.IconSize);
    private readonly Icon smallAppIcon = LoadAppIcon(SystemInformation.SmallIconSize);
    private readonly Bitmap coffeeCup = LoadArtwork("coffee-cup", Green);
    private readonly Bitmap settingsGear = LoadArtwork("settings-gear", GearColor);
    private readonly Panel dashboard = new() { Dock = DockStyle.Fill };
    private readonly Panel overlay = new() { Dock = DockStyle.Fill, Visible = false };
    private readonly PictureBox qr = new()
    {
        Dock = DockStyle.Fill, Size = new Size(ContentWidth, ContentWidth), SizeMode = PictureBoxSizeMode.Zoom,
        AccessibleName = "Receiver QR code"
    };
    private readonly Control readiness = new()
    {
        Size = new Size(22, 22),
        ForeColor = NotReady, AccessibleName = "Projector not ready", TabStop = false
    };
    private readonly Button copy = QrIcon("\uE8C8", "Copy receiver link", TextColor);
    private readonly Button power = QrIcon("\uE7E8", "Turn projection off", Green);
    private readonly Label feedback = new() { AutoSize = true, MaximumSize = new Size(SettingsWidth, 0), Visible = false };
    private readonly ComboBox mode = Picker();
    private readonly ComboBox device = Picker();
    private readonly ComboBox address = Picker();
    private readonly CheckBox media = SettingsToggle("Allow receiver media controls");
    private readonly CheckBox staticReceiver = SettingsToggle("Static receiver");
    private readonly Button retry = ActionButton("Retry capture");
    private readonly Button pcm = ActionButton("Copy PCM link");
    private readonly Button wav = ActionButton("Copy VLC link");
    private RegisteredWaitHandle? activationWait;
    private HostStatus? current;
    private string? displayedQr;
    private bool updating;
    private bool busy;
    private bool refreshInProgress;
    private int refreshVersion;
    private bool closing;

    public ProjectorWindow(EventWaitHandle activated, Process host)
    {
        this.activated = activated;
        this.host = host;
        Text = "WifiAudioProjector";
        const int titleBarHeight = 34;
        ClientSize = UseReceiverColors
            ? new Size(ContentWidth + 2, ContentHeight + titleBarHeight + 2)
            : new Size(ContentWidth, ContentHeight);
        FormBorderStyle = UseReceiverColors ? FormBorderStyle.None : FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        Font = new Font("Segoe UI", 9F);
        Icon = appIcon;
        if (UseReceiverColors)
        {
            ForeColor = TextColor;
            overlay.BackColor = Background;
            feedback.ForeColor = Muted;
        }

        var home = Column();
        home.Padding = new Padding(0, 10, 0, 10);
        var heading = new TableLayoutPanel { Size = new Size(ContentWidth - 30, 30), ColumnCount = 2 };
        heading.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        heading.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 32));
        heading.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        heading.Controls.Add(new Label
        {
            Text = "WifiAudioProjector", Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft,
            Margin = Padding.Empty, Font = new Font(Font.FontFamily, 16, FontStyle.Bold)
        }, 0, 0);
        heading.Controls.Add(CreateCoffeeButton(), 1, 0);
        var qrArea = CreateQrArea();
        home.Controls.AddRange([heading, Caption("Scan QR Code to connect:"), qrArea]);
        foreach (var control in home.Controls.Cast<Control>().Where(control => control != qrArea))
        {
            var margin = control.Margin;
            control.Margin = new Padding(margin.Left + 14, margin.Top, margin.Right + 10, margin.Bottom);
        }
        dashboard.Controls.Add(home);

        overlay.Controls.Add(CreateSettings());
        if (UseReceiverColors)
        {
            BackColor = FrameBorder;
            Padding = new Padding(1);
            var content = new Panel { Dock = DockStyle.Fill, BackColor = Background };
            content.Controls.AddRange([dashboard, overlay]);
            Controls.Add(content);
            Controls.Add(CreateTitleBar(titleBarHeight));
        }
        else
        {
            Controls.AddRange([dashboard, overlay]);
        }

        mode.Items.AddRange([new Choice("Follow Windows default", "follow-default"),
            new Choice("Specific device", "specific-device"), new Choice("All active devices", "all-active")]);
        mode.SelectionChangeCommitted += async (_, _) => await SaveCaptureAsync();
        device.SelectionChangeCommitted += async (_, _) => await SaveCaptureAsync();
        address.SelectionChangeCommitted += async (_, _) => await SendAsync("settings", new { address = Selected(address)?.Value });
        media.CheckedChanged += async (_, _) =>
        {
            if (!updating) await SendAsync("settings", new { mediaControls = media.Checked });
        };
        staticReceiver.CheckedChanged += async (_, _) =>
        {
            if (!updating) await SendAsync("settings", new { staticReceiver = staticReceiver.Checked });
        };
        retry.Click += async (_, _) => await SendAsync("retry");
        pcm.Click += (_, _) => CopyLink(current?.PcmUrl);
        wav.Click += (_, _) => CopyLink(current?.WavUrl);
        timer.Tick += async (_, _) => await RefreshAsync();
        MinimumSize = MaximumSize = Size;
    }

    private FlowLayoutPanel CreateSettings()
    {
        var settings = Column();
        settings.Padding = new Padding(14, 12, 14, 10);
        var back = QrIcon("", "Back to QR code", TextColor);
        back.Anchor = AnchorStyles.Left;
        back.Click += (_, _) => ShowSettings(false);
        qrTips.SetToolTip(back, back.AccessibleName);
        var header = new TableLayoutPanel
        {
            Size = new Size(SettingsWidth, 36), Margin = new Padding(0, 0, 0, 10), ColumnCount = 3
        };
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 40));
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 32));
        header.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        header.Controls.Add(back, 0, 0);
        header.Controls.Add(new Label
        {
            Text = "Settings", Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft,
            Margin = new Padding(0), Font = new Font(Font.FontFamily, 18, FontStyle.Bold)
        }, 1, 0);
        header.Controls.Add(CreateCoffeeButton(), 2, 0);

        pcm.AccessibleDescription = "Copy the compatibility receiver URL";
        wav.AccessibleDescription = "Copy the WAV stream URL for VLC";
        qrTips.SetToolTip(pcm, pcm.AccessibleDescription);
        qrTips.SetToolTip(wav, wav.AccessibleDescription);
        qrTips.SetToolTip(staticReceiver, "Keep the same QR code and receiver link using a local name.");
        var shortcuts = new TableLayoutPanel
        {
            Dock = DockStyle.Fill, BackColor = Color.Transparent, ColumnCount = 2,
            Margin = new Padding(0, 5, 0, 0)
        };
        shortcuts.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
        shortcuts.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
        shortcuts.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        pcm.Dock = wav.Dock = DockStyle.Fill;
        pcm.Margin = new Padding(0, 0, 4, 0);
        wav.Margin = new Padding(4, 0, 0, 0);
        shortcuts.Controls.Add(pcm, 0, 0);
        shortcuts.Controls.Add(wav, 1, 0);

        retry.Visible = false;
        retry.Location = new Point(0, 0);
        var stop = ActionButton("Stop projection", Color.FromArgb(42, 19, 31), StopText);
        if (UseReceiverColors) stop.FlatAppearance.BorderColor = Color.FromArgb(97, 45, 66);
        stop.AutoSize = false;
        stop.Size = new Size(122, 31);
        stop.Location = new Point(SettingsWidth - stop.Width, 0);
        stop.Click += async (_, _) => await SendAsync("stop");
        var footer = new Panel { Size = new Size(SettingsWidth, 32), Margin = new Padding(0, 4, 0, 4) };
        retry.AutoSize = false;
        retry.Size = new Size(108, 31);
        footer.Controls.AddRange([retry, stop]);
        feedback.Margin = new Padding(0, 3, 0, 0);
        feedback.TextChanged += (_, _) => feedback.Visible = feedback.Text.Length > 0;

        settings.Controls.AddRange([
            header,
            SettingsCard("Audio capture", [("Capture source", mode), ("Playback device", device)]),
            SettingsCard("Receiver", [("LAN address", address), ("Static receiver", staticReceiver), ("Media controls", media)], shortcuts),
            footer,
            feedback
        ]);
        return settings;
    }

    private Panel SettingsCard(string title, (string Caption, Control Input)[] rows, Control? actions = null)
    {
        const int headerHeight = 26;
        const int rowHeight = 32;
        var card = new Panel
        {
            Size = new Size(SettingsWidth, 18 + headerHeight + rows.Length * rowHeight + (actions is null ? 0 : 35)),
            Margin = new Padding(0, 0, 0, 10)
        };
        if (UseReceiverColors)
        {
            card.Paint += (_, e) =>
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using var shape = RoundedOutline(Rectangle.Inflate(card.ClientRectangle, -1, -1), 10);
                using var fill = new SolidBrush(SettingsSurface);
                using var outline = new Pen(SettingsOutline);
                e.Graphics.FillPath(fill, shape);
                e.Graphics.DrawPath(outline, shape);
            };
        }
        var contents = new TableLayoutPanel
        {
            Dock = DockStyle.Fill, Padding = new Padding(12, 8, 12, 8), BackColor = Color.Transparent,
            ColumnCount = 2, RowCount = 1 + rows.Length + (actions is null ? 0 : 1)
        };
        contents.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 105));
        contents.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        contents.RowStyles.Add(new RowStyle(SizeType.Absolute, headerHeight));
        var heading = new Label
        {
            Text = title, Dock = DockStyle.Fill, Margin = new Padding(0), TextAlign = ContentAlignment.MiddleLeft,
            Font = new Font(Font.FontFamily, 10, FontStyle.Bold),
            ForeColor = UseReceiverColors ? GearColor : SystemColors.ControlText
        };
        contents.Controls.Add(heading, 0, 0);
        contents.SetColumnSpan(heading, 2);
        for (var index = 0; index < rows.Length; index++)
        {
            var (caption, input) = rows[index];
            var row = index + 1;
            contents.RowStyles.Add(new RowStyle(SizeType.Absolute, rowHeight));
            contents.Controls.Add(new Label
            {
                Text = caption, Dock = DockStyle.Fill, Margin = new Padding(0), TextAlign = ContentAlignment.MiddleLeft,
                ForeColor = UseReceiverColors ? Muted : SystemColors.ControlText
            }, 0, row);
            input.AccessibleName ??= caption;
            input.Margin = new Padding(0);
            input.Anchor = input is ComboBox ? AnchorStyles.Left | AnchorStyles.Right : AnchorStyles.Right;
            contents.Controls.Add(input, 1, row);
        }
        if (actions is not null)
        {
            contents.RowStyles.Add(new RowStyle(SizeType.Absolute, 35));
            contents.Controls.Add(actions, 0, rows.Length + 1);
            contents.SetColumnSpan(actions, 2);
        }
        card.Controls.Add(contents);
        return card;
    }

    private static CheckBox SettingsToggle(string accessibleName)
    {
        var toggle = new CheckBox { AccessibleName = accessibleName, Size = new Size(38, 22) };
        if (!UseReceiverColors) return toggle;

        toggle.FlatStyle = FlatStyle.Flat;
        toggle.Appearance = Appearance.Button;
        toggle.BackColor = SettingsSurface;
        toggle.FlatAppearance.BorderSize = 0;
        toggle.Paint += (_, e) =>
        {
            e.Graphics.Clear(SettingsSurface);
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            var track = Rectangle.Inflate(toggle.ClientRectangle, -1, -1);
            using var shape = RoundedOutline(track, track.Height / 2);
            using var fill = new SolidBrush(toggle.Checked ? Green : Color.FromArgb(54, 54, 61));
            using var outline = new Pen(toggle.Focused ? GearColor : SettingsOutline);
            e.Graphics.FillPath(fill, shape);
            e.Graphics.DrawPath(outline, shape);
            var thumbSize = track.Height - 6;
            var thumbX = toggle.Checked ? track.Right - thumbSize - 3 : track.Left + 3;
            using var thumb = new SolidBrush(toggle.Checked ? Background : TextColor);
            e.Graphics.FillEllipse(thumb, thumbX, track.Top + 3, thumbSize, thumbSize);
        };
        return toggle;
    }

    private static GraphicsPath RoundedOutline(Rectangle bounds, int radius)
    {
        var diameter = radius * 2;
        var outline = new GraphicsPath();
        outline.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
        outline.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
        outline.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
        outline.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
        outline.CloseFigure();
        return outline;
    }

    private Panel CreateQrArea()
    {
        const int inset = 8;
        var area = new Panel
        {
            Size = new Size(ContentWidth, ContentWidth), BackColor = Background,
            Margin = new Padding(0, 3, 0, 3)
        };
        var gear = ArtworkButton(settingsGear, "Settings", GearColor);
        power.Location = new Point(inset, inset);
        power.Anchor = AnchorStyles.Top | AnchorStyles.Left;
        gear.Location = new Point(inset, ContentWidth - inset - gear.Height);
        gear.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
        copy.Location = new Point(ContentWidth - inset - copy.Width, ContentWidth - inset - copy.Height);
        copy.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
        copy.Enabled = false;
        const int badgeInset = 10;
        readiness.Location = new Point(ContentWidth - badgeInset - readiness.Width, badgeInset);
        readiness.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        readiness.Paint += (_, e) =>
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            var circle = Rectangle.Inflate(readiness.ClientRectangle, -1, -1);
            using var fill = new SolidBrush(readiness.ForeColor);
            e.Graphics.FillEllipse(fill, circle);
            if (readiness.Text.Length == 0) return;

            var textBounds = Rectangle.Inflate(circle, -2, -2);
            var fontSize = circle.Height * (readiness.Text.Length > 2 ? 0.40f : 0.56f);
            using var font = new Font(readiness.Font.FontFamily, fontSize, FontStyle.Bold, GraphicsUnit.Pixel);
            TextRenderer.DrawText(e.Graphics, readiness.Text, font, textBounds, Background,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
        };
        gear.Click += (_, _) => ShowSettings(true);
        power.Click += async (_, _) =>
        {
            if (current is not null) await SendAsync("power", new { enabled = !current.PoweredOn });
        };
        copy.Click += (_, _) => CopyLink(current?.ReceiverUrl);
        qr.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) OpenReceiver();
        };
        qrTips.SetToolTip(gear, gear.AccessibleName);
        qrTips.SetToolTip(power, power.AccessibleName);
        qr.AccessibleDescription = "Click to open the receiver in your default browser";
        qrTips.SetToolTip(qr, qr.AccessibleDescription);
        qrTips.SetToolTip(readiness, "Not ready");
        qr.Controls.AddRange([power, gear, copy, readiness]);
        area.Controls.Add(qr);
        return area;
    }

    private static Button QrIcon(string glyph, string name, Color color)
    {
        var button = ActionButton(glyph, Background, color);
        button.AccessibleName = name;
        button.AutoSize = false;
        button.Size = new Size(30, 30);
        button.Font = new Font("Segoe MDL2 Assets", 12F);
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 0;
        if (UseReceiverColors)
        {
            button.FlatAppearance.MouseOverBackColor = Surface;
            button.FlatAppearance.MouseDownBackColor = Surface;
        }
        return button;
    }

    private Button CreateCoffeeButton()
    {
        var coffee = ArtworkButton(coffeeCup, "Buy me a coffee", Green);
        coffee.Anchor = AnchorStyles.Right;
        coffee.Margin = Padding.Empty;
        coffee.Cursor = Cursors.Hand;
        coffee.AccessibleDescription = "Open Buy Me a Coffee in your default browser";
        coffee.Click += (_, _) => OpenBrowser(CoffeeUrl, coffee, "Could not open Buy Me a Coffee.");
        qrTips.SetToolTip(coffee, coffee.AccessibleName);
        return coffee;
    }

    private static Button ArtworkButton(Bitmap artwork, string name, Color color)
    {
        var button = QrIcon("", name, UseReceiverColors ? color : SystemColors.ControlText);
        button.Paint += (_, e) =>
        {
            e.Graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            e.Graphics.DrawImage(artwork, button.ClientRectangle);
        };
        return button;
    }

    private static Bitmap LoadArtwork(string name, Color foreground)
    {
        using var resource = typeof(ProjectorWindow).Assembly.GetManifestResourceStream($"WiFiAudioProjector.{name}.png")
            ?? throw new InvalidOperationException($"The {name} artwork resource is missing.");
        using var mask = Image.FromStream(resource);
        var artwork = new Bitmap(mask.Width, mask.Height);
        using var graphics = Graphics.FromImage(artwork);
        using var attributes = new ImageAttributes();
        var color = UseReceiverColors ? foreground : SystemColors.ControlText;
        attributes.SetColorMatrix(new ColorMatrix
        {
            Matrix00 = color.R / 255f,
            Matrix11 = color.G / 255f,
            Matrix22 = color.B / 255f
        });
        graphics.DrawImage(mask, new Rectangle(Point.Empty, artwork.Size),
            0, 0, mask.Width, mask.Height, GraphicsUnit.Pixel, attributes);
        return artwork;
    }

    private Panel CreateTitleBar(int height)
    {
        var titleBar = new Panel { Dock = DockStyle.Top, Height = height, BackColor = Surface };
        var title = new Label
        {
            Text = Text, Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(12, 0, 0, 0), ForeColor = Muted
        };
        var minimize = TitleButton("−", "Minimize", Purple);
        var close = TitleButton("×", "Close window", StopColor);
        minimize.Click += (_, _) => WindowState = FormWindowState.Minimized;
        close.Click += (_, _) => Close();
        title.MouseDown += DragTitleBar;
        titleBar.MouseDown += DragTitleBar;
        titleBar.Controls.AddRange([title, minimize, close]);
        return titleBar;
    }

    private static Button TitleButton(string glyph, string label, Color hover)
    {
        var button = ActionButton(glyph);
        button.AccessibleName = label;
        button.AutoSize = false;
        button.Dock = DockStyle.Right;
        button.Width = 42;
        button.FlatAppearance.BorderSize = 0;
        button.FlatAppearance.MouseOverBackColor = hover;
        button.FlatAppearance.MouseDownBackColor = hover;
        return button;
    }

    private void DragTitleBar(object? sender, MouseEventArgs e)
    {
        if (e.Button != MouseButtons.Left) return;
        const uint nonClientLeftButtonDown = 0x00A1;
        const int captionHit = 2;
        ReleaseCapture();
        SendMessageW(Handle, nonClientLeftButtonDown, captionHit, 0);
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        activationWait = ThreadPool.RegisterWaitForSingleObject(activated, (_, _) =>
        {
            if (!IsDisposed && IsHandleCreated) BeginInvoke(ShowWindow);
        }, null, Timeout.Infinite, executeOnlyOnce: false);
        host.Exited += HostExited;
        host.EnableRaisingEvents = true;
        timer.Start();
        _ = RefreshAsync();
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        const uint setIcon = 0x0080;
        SendMessageW(Handle, setIcon, 0, smallAppIcon.Handle);
        SendMessageW(Handle, setIcon, 1, appIcon.Handle);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        closing = true;
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            host.Exited -= HostExited;
            activationWait?.Unregister(null);
            timer.Dispose();
            qrTips.Dispose();
            client.Dispose();
            qr.Image?.Dispose();
        }
        base.Dispose(disposing);
        if (disposing)
        {
            smallAppIcon.Dispose();
            appIcon.Dispose();
            coffeeCup.Dispose();
            settingsGear.Dispose();
        }
    }

    private static Icon LoadAppIcon(Size size)
    {
        using var resource = typeof(ProjectorWindow).Assembly.GetManifestResourceStream("WiFiAudioProjector.projector.ico")
            ?? throw new InvalidOperationException("The projector icon resource is missing.");
        return new Icon(resource, size);
    }

    private void HostExited(object? sender, EventArgs e)
    {
        if (!IsDisposed && IsHandleCreated) BeginInvoke(() => { closing = true; Close(); });
    }

    private void ShowWindow()
    {
        if (closing) return;
        Show();
        WindowState = FormWindowState.Normal;
        Activate();
        _ = RefreshAsync();
    }

    private void ShowSettings(bool open)
    {
        overlay.Visible = open;
        dashboard.Visible = !open;
        if (open) overlay.BringToFront();
        _ = RefreshAsync();
    }

    private async Task RefreshAsync()
    {
        if (!Visible || busy || closing || refreshInProgress) return;
        refreshInProgress = true;
        var version = refreshVersion;
        try
        {
            var next = await client.GetFromJsonAsync<HostStatus>("status");
            if (next is not null && !busy && !closing && version == refreshVersion) Render(next);
        }
        catch (HttpRequestException)
        {
            if (version == refreshVersion) UpdateReadiness(false);
        }
        catch (TaskCanceledException)
        {
            if (version == refreshVersion) UpdateReadiness(false);
        }
        finally
        {
            refreshInProgress = false;
            if (version != refreshVersion) _ = RefreshAsync();
        }
    }

    private async Task SendAsync(string endpoint, object? body = null)
    {
        if (busy || closing || current is null) return;
        busy = true;
        refreshVersion++;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
            {
                Content = JsonContent.Create(body ?? new { })
            };
            request.Headers.Add("Origin", "http://127.0.0.1:39395");
            request.Headers.Add("x-wap-control", current.Token);
            using var response = await client.SendAsync(request);
            if (!response.IsSuccessStatusCode)
            {
                var error = await response.Content.ReadFromJsonAsync<JsonElement>();
                feedback.Text = error.TryGetProperty("error", out var message)
                    ? message.GetString() : "The projector could not update this setting.";
            }
            else
            {
                feedback.Text = "";
                if (endpoint == "stop") closing = true;
                if (endpoint == "power")
                {
                    var result = await response.Content.ReadFromJsonAsync<ProjectionPower>();
                    if (result is not null)
                    {
                        current = current with { PoweredOn = result.PoweredOn };
                        UpdatePower(result.PoweredOn);
                        if (!result.PoweredOn) UpdateReadiness(false);
                    }
                }
            }
        }
        catch (Exception error) when (error is HttpRequestException or TaskCanceledException or JsonException)
        {
            feedback.Text = "The projector could not update this setting.";
        }
        finally
        {
            busy = false;
        }
        await RefreshAsync();
    }

    private async Task SaveCaptureAsync()
    {
        var selection = Selected(mode)?.Value;
        if (selection == "specific-device" && Selected(device) is null)
        {
            feedback.Text = "No active playback device is available.";
            await RefreshAsync();
            return;
        }
        await SendAsync("settings", new { selection = new { mode = selection, deviceId = Selected(device)?.Value } });
    }

    private void Render(HostStatus next)
    {
        current = next;
        updating = true;
        try
        {
            copy.Enabled = next.ReceiverUrl.Length > 0;
            if (qrTips.GetToolTip(copy) != next.ReceiverUrl)
            {
                qrTips.SetToolTip(copy, next.ReceiverUrl);
                copy.AccessibleDescription = next.ReceiverUrl;
            }
            qr.Cursor = copy.Enabled ? Cursors.Hand : Cursors.Default;
            if (displayedQr != next.Qr)
            {
                Image? image = null;
                if (next.Qr is not null && next.Qr.StartsWith("data:image/png;base64,", StringComparison.Ordinal))
                {
                    using var bytes = new MemoryStream(Convert.FromBase64String(next.Qr["data:image/png;base64,".Length..]));
                    using var source = Image.FromStream(bytes);
                    image = new Bitmap(source);
                }
                qr.Image?.Dispose();
                qr.Image = image;
                displayedQr = next.Qr;
            }
            var captureReady = next.Capture?.HelperConnected == true && next.Capture.Devices.Any(device => device.IsCapturing);
            var ready = next.PoweredOn && captureReady && !next.Restarting && next.CaptureError.Length == 0
                && string.IsNullOrEmpty(next.ReceiverLinkError)
                && copy.Enabled && qr.Image is not null;
            UpdatePower(next.PoweredOn);
            UpdateReadiness(ready, next.ConnectedReceivers);
            if (!mode.DroppedDown) Select(mode, next.Settings.Selection.Mode);
            var active = next.Capture?.Devices.Where(item => item.IsActive).ToArray() ?? [];
            var preferred = active.FirstOrDefault(item => item.Id == next.Settings.Selection.DeviceId)
                ?? active.FirstOrDefault(item => item.IsDefault) ?? active.FirstOrDefault();
            Populate(device, active.Select(item => new Choice(item.Name + (item.IsDefault ? " (Default)" : ""), item.Id)), preferred?.Id);
            Populate(address, new[] { new Choice("Automatic", "") }.Concat(next.Addresses.Select(ip => new Choice(ip, ip))),
                next.Addresses.Contains(next.Settings.Address) ? next.Settings.Address : "");
            address.Enabled = !next.StaticReceiverEnabled;
            staticReceiver.Checked = next.StaticReceiverEnabled;
            mode.Enabled = next.Capture?.HelperConnected == true;
            device.Enabled = mode.Enabled && next.Settings.Selection.Mode == "specific-device" && active.Length > 0;
            media.Checked = next.Settings.MediaControls;
            retry.Visible = !next.Restarting && next.CaptureError.Length > 0 && next.ReceiverUrl.Length > 0;
            pcm.Enabled = next.PcmUrl.Length > 0;
            wav.Enabled = next.WavUrl.Length > 0;
            if (!string.IsNullOrEmpty(next.ReceiverLinkError))
                feedback.Text = next.ReceiverLinkError;
            else if (next.CaptureError.Length > 0 || next.WebRtcError.Length > 0)
                feedback.Text = next.CaptureError.Length > 0 ? next.CaptureError : next.WebRtcError;
            else if (next.Settings.Selection.Mode == "specific-device" && !active.Any(item => item.Id == next.Settings.Selection.DeviceId))
                feedback.Text = "Saved device unavailable. Choose a playback device or Follow Windows default.";
            else if (feedback.Text == displayedIssue)
                feedback.Text = "";
            displayedIssue = feedback.Text;
        }
        finally
        {
            updating = false;
        }
    }

    private string displayedIssue = "";

    private void UpdatePower(bool enabled)
    {
        var hint = enabled ? "Turn projection off" : "Turn projection on";
        if (UseReceiverColors) power.ForeColor = enabled ? Green : NotReady;
        power.AccessibleName = hint;
        if (qrTips.GetToolTip(power) != hint) qrTips.SetToolTip(power, hint);
    }

    private void UpdateReadiness(bool ready, int count = 0)
    {
        var color = ready ? Green : NotReady;
        var number = ready && count > 0 ? (count > 99 ? "99+" : count.ToString()) : "";
        if (readiness.ForeColor != color || readiness.Text != number) readiness.Invalidate();
        readiness.ForeColor = color;
        readiness.Text = number;
        readiness.AccessibleName = ready ? "Projector ready" : "Projector not ready";
        var hint = !ready ? "Not ready" : count switch
        {
            0 => "Ready",
            1 => "Ready · 1 receiver connected",
            _ => $"Ready · {count} receivers connected"
        };
        if (qrTips.GetToolTip(readiness) != hint)
        {
            qrTips.SetToolTip(readiness, hint);
            readiness.AccessibleDescription = hint;
        }
    }

    private void OpenReceiver()
    {
        if (!Uri.TryCreate(current?.ReceiverUrl, UriKind.Absolute, out var url)
            || (url.Scheme != Uri.UriSchemeHttp && url.Scheme != Uri.UriSchemeHttps))
            return;

        OpenBrowser(url, copy, "Could not open the browser. Use the copy icon to get the link.");
    }

    private void OpenBrowser(Uri url, Control anchor, string failureMessage)
    {
        try
        {
            using var browser = Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true });
        }
        catch (System.ComponentModel.Win32Exception)
        {
            qrTips.Show(failureMessage, anchor, 3500);
        }
    }

    private void CopyLink(string? value)
    {
        if (string.IsNullOrEmpty(value)) return;
        try
        {
            Clipboard.SetText(value);
            if (overlay.Visible) feedback.Text = "Link copied.";
            else qrTips.Show("Link copied.", copy, 1400);
        }
        catch (System.Runtime.InteropServices.ExternalException)
        {
            if (overlay.Visible) feedback.Text = "Clipboard unavailable.";
        }
    }

    private static ComboBox Picker()
    {
        var picker = new ComboBox { DropDownWidth = 295, DropDownStyle = ComboBoxStyle.DropDownList };
        if (UseReceiverColors)
        {
            picker.FlatStyle = FlatStyle.Flat;
            picker.BackColor = Surface;
            picker.ForeColor = TextColor;
            picker.DrawMode = DrawMode.OwnerDrawFixed;
            picker.HandleCreated += (_, _) => SetWindowTheme(picker.Handle, "DarkMode_CFD", null);
            picker.DrawItem += (_, item) =>
            {
                var inList = (item.State & DrawItemState.ComboBoxEdit) == 0;
                var highlighted = inList && (item.State & DrawItemState.Selected) != 0;
                using var fill = new SolidBrush(highlighted ? Purple : Surface);
                item.Graphics.FillRectangle(fill, item.Bounds);
                if (item.Index < 0) return;
                var text = picker.GetItemText(picker.Items[item.Index]);
                TextRenderer.DrawText(item.Graphics, text, picker.Font, item.Bounds, picker.Enabled ? TextColor : Muted,
                    TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);
                item.DrawFocusRectangle();
            };
        }
        return picker;
    }

    private static Label Caption(string text) => new()
    {
        Text = text, AutoSize = true, Margin = new Padding(3, 7, 3, 2),
        ForeColor = UseReceiverColors ? Muted : SystemColors.ControlText
    };

    private static Button ActionButton(string text, Color? fill = null, Color? foreground = null)
    {
        var button = new Button { Text = text, AutoSize = true };
        if (UseReceiverColors)
        {
            button.UseVisualStyleBackColor = false;
            button.FlatStyle = FlatStyle.Flat;
            button.BackColor = fill ?? Surface;
            button.ForeColor = foreground ?? TextColor;
            button.FlatAppearance.BorderColor = fill ?? Color.FromArgb(57, 57, 57);
            button.FlatAppearance.MouseOverBackColor = ControlPaint.Light(button.BackColor, 0.15f);
            button.FlatAppearance.MouseDownBackColor = ControlPaint.Light(button.BackColor, 0.25f);
        }
        return button;
    }
    private static FlowLayoutPanel Column() => new()
    {
        Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false,
        AutoScroll = true, Padding = new Padding(14, 10, 10, 10)
    };
    private static Choice? Selected(ComboBox combo) => combo.SelectedItem as Choice;
    private static void Select(ComboBox combo, string? value) =>
        combo.SelectedItem = combo.Items.OfType<Choice>().FirstOrDefault(item => item.Value == value);

    private static void Populate(ComboBox combo, IEnumerable<Choice> items, string? value)
    {
        if (combo.DroppedDown) return;
        var choices = items.ToArray();
        if (!combo.Items.OfType<Choice>().SequenceEqual(choices))
        {
            combo.Items.Clear();
            combo.Items.AddRange(choices);
        }
        Select(combo, value);
    }

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint SendMessageW(nint window, uint message, nint wParam, nint lParam);

    [DllImport("uxtheme.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SetWindowTheme(IntPtr window, string? subAppName, string? subIdList);

    private sealed record Choice(string Name, string Value)
    {
        public override string ToString() => Name;
    }
    private sealed record HostStatus(string Token, HostSettings Settings, string[] Addresses, string ReceiverUrl,
        string? Qr, string PcmUrl, string WavUrl, CaptureState? Capture, string CaptureError, string WebRtcError,
        bool Restarting, bool PoweredOn, int ConnectedReceivers, bool StaticReceiverEnabled, string? ReceiverLinkError);
    private sealed record ProjectionPower(bool PoweredOn);
    private sealed record HostSettings(Selection Selection, string Address, bool MediaControls);
    private sealed record Selection(string Mode, string? DeviceId);
    private sealed record CaptureState(Device[] Devices, bool HelperConnected);
    private sealed record Device(string Id, string Name, bool IsDefault, bool IsActive, bool IsCapturing);
}
#endif
