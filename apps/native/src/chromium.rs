//! The editor's windows. winit owns every HWND. Chromium runs its own
//! message loop so a paint, layout or modal dialog cannot pace the simulation.
mod bridge;
mod client;
mod colour;
mod drag;
pub(crate) mod frame;
mod hooks;
mod input;
mod keys;
mod legacy;
#[cfg(target_os = "macos")]
mod mac;
mod mouse3d;
mod overlay;
#[cfg(unix)]
pub(crate) mod overlay_unix;
mod update;
mod vsync;

use crate::{Options, Result, link::Link};
use cef::{
    Browser, DragData, DragOperationsMask, ImplBrowser, ImplBrowserHost, ImplFrame, ImplJsdialogCallback, JsdialogCallback, Rect,
    args::Args,
};
use client::{Bounds, Ui, View};
pub(crate) use client::release;
pub(crate) use colour::capture_region;
pub(crate) use legacy::read_legacy;
pub(crate) use update::check_update;
use std::{
    collections::{HashMap, HashSet}, env,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
#[cfg(windows)]
use std::{ffi::c_void, ptr::null_mut};
#[cfg(windows)]
use windows_sys::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
#[cfg(windows)]
use windows::{
    Win32::{
        System::Ole::OleInitialize,
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    },
    core::{HSTRING, w},
};
#[cfg(windows)]
use winit::platform::windows::WindowAttributesExtWindows;
use winit::{
    application::ApplicationHandler,
    dpi::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize},
    event::{DeviceEvent, DeviceId, StartCause, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy},
    window::{Fullscreen, Window, WindowId},
};

/// What Chromium's threads tell the one that owns the windows.
enum Notice {
    Opened(Browser, Arc<View>),
    Closed(i32),
    Flushed { serial: i32, saved: bool },
    /// Another program asked the event window to close, not the editor's.
    #[cfg(windows)]
    CloseAsked,
    Relaunched(Vec<PathBuf>, Option<Link>),
    /// A program began to follow the run, or stopped.
    Followed,
    DisplayChanged,
    Lost,
    Failed(String),
    Pump(i64),
    Window { action: String, panel: String },
    Page(i32, Page),
}

/// What a page wants from its own window.
enum Page {
    Cursor(isize),
    Title(String),
    Link(String),
    Fullscreen(bool),
    Draggable(Vec<frame::DragRegion>),
    Hold(bool),
    Colour(f64, f64),
    Mouse3dReady,
    Editing(bool),
    /// A question, or a message if there is nothing to choose.
    Ask { text: String, choice: bool, answer: JsdialogCallback },
    Caret(Rect),
    Drag(DragData, DragOperationsMask),
    Drop,
    Crashed(String),
}

struct WindowState {
    // Drop hooks and Unix panel presenter before the winit window.
    input: input::Input,
    frame: frame::Frame,
    #[cfg(unix)]
    panel_presenter: Option<overlay_unix::PanelPresenter>,
    window: Arc<Window>,
    browser: Browser,
    view: Arc<View>,
    hidden: bool,
}

struct Shell {
    options: Options,
    events: EventLoopProxy<Notice>,
    vsync: vsync::Vsync,
    main_frame: Option<frame::Frame>,
    main: Option<Arc<Window>>,
    windows: HashMap<i32, WindowState>,
    pending_chrome: HashSet<String>,
    /// Files to open that arrived before the editor's browser did.
    pending_open: Vec<PathBuf>,
    /// A link to open once the page has saved.
    pending_link: Option<Link>,
    failure: Option<String>,
    crashed: Option<Instant>,
    serial: i32,
    flushing: bool,
    flush_deadline: Option<Instant>,
    #[cfg(target_os = "macos")]
    pump_at: Option<Instant>,
    #[cfg(target_os = "macos")]
    last_pump: Instant,
    quitting: bool,
}

/// How long a failing program waits for the page to save its work.
const FLUSH: Duration = Duration::from_secs(3);

/// Where a panel opens again. The page knows the corner in its own pixels,
/// whose size depends on the monitor it was on. That one may be gone.
fn corner(events: &ActiveEventLoop, x: i32, y: i32) -> Option<PhysicalPosition<i32>> {
    events.available_monitors().find_map(|monitor| {
        let at: PhysicalPosition<i32> = LogicalPosition::new(x, y).to_physical(monitor.scale_factor());
        crate::placement::reachable(at, monitor.position(), monitor.size()).then_some(at)
    })
}

impl WindowState {
    fn page(&mut self, page: Page) {
        match page {
            Page::Cursor(cursor) => self.input.cursor(cursor),
            Page::Title(title) if self.view.panel.is_some() => self.window.set_title(&title),
            Page::Title(title) => self.window.set_title(&format!("{title} · Native")),
            Page::Hold(on) => self.input.hold(on),
            Page::Mouse3dReady => self.input.mouse3d_ready(),
            Page::Colour(x, y) => {
                let Bounds { hwnd, scale, .. } = *self.view.bounds.lock().unwrap();
                let colour = colour::at(hwnd, (x * scale) as i32, (y * scale) as i32).unwrap_or_default();
                client::run(&self.browser, &format!("window.__oipPage.colour('{colour}')"));
            }
            Page::Editing(on) => self.window.set_ime_allowed(on),
            Page::Caret(at) => {
                let scale = self.view.bounds.lock().unwrap().scale;
                let pixels = |dips: i32| f64::from(dips) * scale;
                self.window.set_ime_cursor_area(
                    PhysicalPosition::new(pixels(at.x), pixels(at.y)),
                    PhysicalSize::new(pixels(at.width), pixels(at.height)),
                );
            }
            Page::Drag(data, allowed) => self.input.drag(data, allowed),
            Page::Drop => self.input.show_cursor(),
            Page::Draggable(regions) => self.frame.state().set_regions(regions),
            // A benchmark runs out of sight, and opens nothing on the desktop.
            Page::Fullscreen(on) => {
                self.frame.state().set_fullscreen(on);
                if self.view.bench.is_none() {
                    self.window.set_fullscreen(on.then_some(Fullscreen::Borderless(None)));
                }
            }
            Page::Link(url) => match &self.view.bench {
                Some(dir) => { let _ = std::fs::write(dir.join("link.txt"), url); }
                None => open_url(&url),
            },
            Page::Ask { .. } | Page::Crashed(_) => {}
        }
    }

    /// Keep Chromium's idea of the window in step with the real one.
    fn place(&mut self, vsync: &vsync::Vsync) -> Result<()> {
        let Some(host) = self.browser.host() else { return Ok(()) };
        let next = Bounds::of(&self.window, self.view.bench.is_some())?;
        let away = self.window.is_minimized().unwrap_or(false) || next.page.width == 0 || next.page.height == 0;
        // A hidden page pauses its run, and a program may be following that.
        let hidden = away && !crate::services::followed();
        let period = Duration::from_secs_f64(next.refresh_ms / 1000.);
        if hidden != self.hidden {
            host.was_hidden(i32::from(hidden));
            self.hidden = hidden;
            vsync.set(self.browser.identifier(), host.clone(), period, !hidden);
        }
        // A minimized window has no size. Keep the last one, or the page
        // would lay itself out for a single pixel.
        if away { return Ok(()); }
        let old = std::mem::replace(&mut *self.view.bounds.lock().unwrap(), next);
        self.frame.state().set_scale(next.scale);
        if self.view.panel.is_none() {
            self.view.host.set_refresh_ms(next.refresh_ms);
            #[cfg(unix)]
            self.view.host.set_page_size(next.page.width, next.page.height);
        }
        if next == old { return Ok(()); }
        if next.hertz != old.hertz || (next.refresh_ms - old.refresh_ms).abs() > 1e-3 {
            host.set_windowless_frame_rate(next.hertz);
            vsync.set(self.browser.identifier(), host.clone(), period, !self.hidden);
        }
        if next.refresh_ms != old.refresh_ms {
            self.view.send_refresh(&self.browser);
        }
        if next.scale != old.scale || next.frame != old.frame || next.screen != old.screen {
            host.notify_move_or_resize_started();
            host.notify_screen_info_changed();
        }
        if next.page.width != old.page.width || next.page.height != old.page.height || next.scale != old.scale {
            host.was_resized();
        }
        Ok(())
    }
}

impl Shell {
    fn start(&mut self, events: &ActiveEventLoop) -> Result<()> {
        let (window, frame, host) = self.options.open(events)?;
        let proxy = self.events.clone();
        crate::services::on_follow(move || { let _ = proxy.send_event(Notice::Followed); });
        #[cfg(windows)]
        {
            let proxy = self.events.clone();
            frame::guard_event_window(move || { let _ = proxy.send_event(Notice::CloseAsked); });
        }
        let bench = self.options.bench.is_some();
        let bounds = Bounds::of(&window, bench)?;
        host.set_refresh_ms(bounds.refresh_ms);
        #[cfg(unix)]
        host.set_page_size(bounds.page.width, bounds.page.height);
        let url = self.options.url(&format!("{}/app/", host.origin));
        let mut grants = bridge::grant(&host, bench).ok_or("Cannot initialize CEF editor access")?;
        let info = client::window_info(bounds.hwnd);
        let view = View::new(Arc::new(host), self.events.clone(), bounds, None, None, self.options.bench.clone());
        self.main_frame = Some(frame);
        self.main = Some(window);
        if cef::browser_host_create_browser(
            Some(&info), Some(&mut Ui::new(view)), Some(&url.as_str().into()),
            Some(&client::settings(bounds.hertz)), Some(&mut grants), None,
        ) == 0 {
            return Err("Cannot create accelerated Chromium editor".into());
        }
        Ok(())
    }

    fn attach(&mut self, events: &ActiveEventLoop, browser: Browser, view: Arc<View>) -> Result<()> {
        let bench = self.options.bench.is_some();
        let (window, frame) = if let Some(panel) = &view.panel {
            let mut attributes = Window::default_attributes()
                .with_title("Open Industry Project")
                .with_inner_size(LogicalSize::new(panel.width.max(240), panel.height.max(180)))
                .with_active(!bench);
            #[cfg(windows)]
            {
                attributes = attributes.with_drag_and_drop(false);
            }
            if bench {
                // The page has the scale of the test, not the one of the monitor.
                let page = view.bounds.lock().unwrap().page;
                attributes = attributes.with_inner_size(PhysicalSize::new(page.width, page.height))
                    .with_position(LogicalPosition::new(-18000, -18000));
            } else if panel.x_set != 0 && panel.y_set != 0 && let Some(at) = corner(events, panel.x, panel.y) {
                attributes = attributes.with_position(at);
            }
            let window = Arc::new(events.create_window(attributes).map_err(|e| e.to_string())?);
            let unified = view.panel_name.as_deref().is_some_and(|name| self.pending_chrome.remove(name));
            let size = window.inner_size();
            let frame = frame::Frame::new(&window, if unified { frame::POPOUT_BAR_HEIGHT } else { 0 }, unified.then_some(size));
            crate::set_icon(&window);
            (window, frame)
        } else {
            let window = self.main.clone().ok_or("Missing main window")?;
            let frame = self.main_frame.take().ok_or("Missing main window frame")?;
            (window, frame)
        };
        let bounds = Bounds::of(&window, bench)?;
        *view.bounds.lock().unwrap() = bounds;
        if view.panel.is_none() {
            view.host.set_refresh_ms(bounds.refresh_ms);
            #[cfg(unix)]
            view.host.set_page_size(bounds.page.width, bounds.page.height);
        }
        frame.state().set_scale(bounds.scale);
        frame.state().attach(browser.clone());
        let display_proxy = self.events.clone();
        frame.state().on_display_change(move || {
            let _ = display_proxy.send_event(Notice::DisplayChanged);
        });
        let host = browser.host().ok_or("Missing browser host")?;
        let focused = window.has_focus() || bench;
        let input = input::Input::new(window.clone(), bounds.hwnd, browser.clone(), host.clone(), view.clone());
        let id = browser.identifier();
        if view.panel.is_none() { update::watch(browser.clone()); }
        #[cfg(unix)]
        let panel_presenter = if view.panel.is_some() {
            overlay_unix::PanelPresenter::start(bounds.hwnd, window.clone())
                .inspect_err(|e| eprintln!("Panel presenter failed: {e}"))
                .ok()
        } else {
            None
        };
        self.windows.insert(
            id,
            WindowState {
                input,
                frame,
                #[cfg(unix)]
                panel_presenter,
                window,
                browser,
                view,
                hidden: false,
            },
        );
        self.open_pending();
        self.load_link();
        if self.quitting {
            host.close_browser(1);
        } else {
            host.set_windowless_frame_rate(bounds.hertz);
            host.notify_screen_info_changed();
            host.was_resized();
            host.set_focus(i32::from(focused));
            host.invalidate(cef::PaintElementType::VIEW);
            self.vsync.set(id, host.clone(), Duration::from_secs_f64(bounds.refresh_ms / 1000.), true);
            host.send_external_begin_frame();
        }
        Ok(())
    }

    fn editor(&self) -> Option<&WindowState> {
        self.windows.values().find(|state| state.view.panel.is_none())
    }

    fn open_pending(&mut self) {
        if self.pending_open.is_empty() || self.editor().is_none() { return; }
        let paths = std::mem::take(&mut self.pending_open);
        let Some(state) = self.editor() else { return };
        let mut queued = false;
        for path in paths {
            queued |= state.view.host.queue_open(&path);
        }
        if queued {
            client::run(&state.browser, "window.dispatchEvent(new Event('oip-open-pending'))");
        }
    }

    /// Load the editor again at what a link names. The page saves first, as before it closes.
    fn follow(&mut self, link: Link) {
        if link.query.is_empty() { return; }
        let Some(state) = self.editor() else {
            // No page yet. It starts at the link.
            if self.main.is_none() { self.options.link = Some(link); } else { self.pending_link = Some(link); }
            return;
        };
        let url = state.browser.main_frame().map(|frame| bridge::text(frame.url())).unwrap_or_default();
        // The window is closing if it waits for the page and no link does.
        if link.is_open(&url) || self.flushing && self.pending_link.is_none() { return; }
        self.pending_link = Some(link);
        self.flush();
    }

    fn load_link(&mut self) {
        let Some(link) = self.pending_link.take() else { return };
        self.options.link = Some(link);
        let Some(state) = self.editor() else { return };
        let url = self.options.url(&format!("{}/app/", state.view.host.origin));
        if let Some(frame) = state.browser.main_frame() { frame.load_url(Some(&url.as_str().into())); }
    }

    fn ask(&self, window: &Window, text: &str, choice: bool, warning: bool) -> bool {
        // Nobody answers in a benchmark.
        if let Some(dir) = &self.options.bench { return std::fs::write(dir.join("asked.txt"), text).is_ok(); }
        crate::ask(window, text, choice, warning)
    }

    fn confirm_exit(&self) -> bool {
        self.confirm_loss("Close")
    }

    fn confirm_loss(&self, action: &str) -> bool {
        let text = &format!("Project writes are still pending or failed. {action} anyway and lose unsaved changes?");
        self.main.as_ref().is_none_or(|window| self.ask(window, text, true, true))
    }

    fn quit(&mut self) {
        if !self.quitting && self.main.is_some() && let Err(error) = self.options.placement.save() {
            eprintln!("Cannot save window placement: {error}");
        }
        self.quitting = true;
        self.flush_deadline = None;
        self.vsync.clear();
        // Chromium takes a moment to end, and takes the editor's picture first.
        for window in self.main.iter().chain(self.windows.values().map(|state| &state.window)) { window.set_visible(false); }
        for state in self.windows.values() {
            if let Some(host) = state.browser.host() { host.close_browser(1); }
        }
    }

    /// Ask the page to save. It answers with the serial.
    fn flush(&mut self) -> bool {
        self.serial += 1;
        let script = format!("window.__oipNative?.close({})", self.serial);
        self.flushing = self.editor().inspect(|state| client::run(&state.browser, &script)).is_some();
        self.flushing
    }

    /// Close with this message, after the page saved what it still holds.
    fn fail(&mut self, events: &ActiveEventLoop, message: String) {
        if self.failure.is_some() { return; }
        self.failure = Some(message);
        if self.quitting { return; }
        if self.flush() {
            let deadline = Instant::now() + FLUSH;
            self.flush_deadline = Some(deadline);
            events.set_control_flow(ControlFlow::WaitUntil(deadline));
        } else {
            self.quit();
            if self.windows.is_empty() { events.exit(); }
        }
    }

    fn close(&mut self, id: i32) {
        if self.quitting { return; }
        let state = &self.windows[&id];
        if state.view.panel.is_some() {
            if let Some(host) = state.browser.host() { host.close_browser(0); }
        } else if !self.flushing {
            self.flush();
        } else if self.confirm_exit() {
            self.quit();
        }
    }

    /// The editor saves as it changes, so loading it again brings the project
    /// back. A second crash in a short time means that it would not help.
    fn crashed(&mut self, events: &ActiveEventLoop, id: i32, reason: String) {
        let Some(state) = self.windows.get_mut(&id) else { return };
        eprintln!("{reason}");
        state.input.release();
        if state.view.panel.is_some() {
            if let Some(host) = state.browser.host() { host.close_browser(1); }
        } else if self.crashed.replace(Instant::now()).is_none_or(|last| last.elapsed() > Duration::from_secs(30)) {
            self.flushing = false;
            self.pending_link = None;
            state.browser.reload();
        } else if self.failure.replace(reason).is_none() {
            self.quit();
            if self.windows.is_empty() { events.exit(); }
        }
    }
}

impl ApplicationHandler<Notice> for Shell {
    fn resumed(&mut self, events: &ActiveEventLoop) {
        if self.main.is_none() && let Err(error) = self.start(events) { self.fail(events, error); }
    }

    fn new_events(&mut self, events: &ActiveEventLoop, cause: StartCause) {
        if let StartCause::ResumeTimeReached { .. } = cause
            && self.flush_deadline.is_some_and(|at| Instant::now() >= at)
        {
            self.flush_deadline = None;
            events.set_control_flow(ControlFlow::Wait);
            self.quit();
        }
    }

    fn user_event(&mut self, events: &ActiveEventLoop, notice: Notice) {
        match notice {
            Notice::Opened(browser, view) => {
                if let Err(error) = self.attach(events, browser.clone(), view) {
                    if let Some(host) = browser.host() { host.close_browser(1); }
                    self.fail(events, error);
                }
            }
            Notice::Closed(id) => {
                self.vsync.remove(id);
                if let Some(state) = self.windows.remove(&id) && state.view.panel.is_none() { self.quit(); }
                if self.quitting && self.windows.is_empty() { events.exit(); }
            }
            Notice::Flushed { serial, saved } if self.flushing && !self.quitting && serial == self.serial => {
                self.flushing = false;
                self.flush_deadline = None;
                if self.pending_link.is_some() && self.failure.is_none() {
                    if saved || self.confirm_loss("Open the link") { self.load_link(); } else { self.pending_link = None; }
                } else if saved || self.failure.is_some() || self.confirm_exit() { self.quit(); }
            }
            Notice::Flushed { .. } => {}
            // taskkill asks every window. The editor's own request is then already under way, and a second one would
            // ask the person whether to lose unsaved work.
            #[cfg(windows)]
            Notice::CloseAsked => if !self.flushing {
                match self.windows.iter().find(|(_, state)| state.view.panel.is_none()).map(|(&id, _)| id) {
                    Some(id) => self.close(id),
                    None => self.quit(),
                }
            },
            Notice::Relaunched(paths, link) => if !self.quitting {
                if let Some(window) = &self.main {
                    window.set_minimized(false);
                    window.focus_window();
                }
                self.pending_open.extend(paths);
                self.open_pending();
                if let Some(link) = link { self.follow(link); }
            },
            Notice::Followed | Notice::DisplayChanged => {
                if let Some(error) = self.windows.values_mut().find_map(|state| state.place(&self.vsync).err()) {
                    self.fail(events, error);
                }
            }
            Notice::Lost => if let Some(state) = self.editor() {
                client::run(&state.browser, "window.__oipNative?.lost?.()");
            },
            Notice::Failed(error) => self.fail(events, error),
            Notice::Pump(delay_ms) => {
                #[cfg(target_os = "macos")]
                if !self.quitting {
                    let delay = Duration::from_millis(delay_ms.clamp(0, 16) as u64);
                    let next = Instant::now() + delay;
                    self.pump_at = Some(self.pump_at.map_or(next, |cur| cur.min(next)));
                }
                #[cfg(not(target_os = "macos"))]
                let _ = delay_ms;
            }
            Notice::Window { action, panel } => {
                if action == "chrome:on" && !panel.is_empty() {
                    if let Some(state) = self.windows.values().find(|s| s.view.panel_name.as_deref() == Some(panel.as_str())) {
                        let dark = state.window.theme() != Some(winit::window::Theme::Light);
                        state.frame.set_bar_height(frame::POPOUT_BAR_HEIGHT, dark);
                    } else {
                        self.pending_chrome.insert(panel);
                    }
                } else if action == "chrome:off" && !panel.is_empty() {
                    self.pending_chrome.remove(&panel);
                    if let Some(state) = self.windows.values().find(|s| s.view.panel_name.as_deref() == Some(panel.as_str())) {
                        state.frame.set_bar_height(0, false);
                    }
                } else {
                    let target_id = if panel.is_empty() {
                        self.windows.iter().find(|(_, s)| s.view.panel.is_none()).map(|(&id, _)| id)
                    } else {
                        self.windows.iter().find(|(_, s)| s.view.panel_name.as_deref() == Some(panel.as_str())).map(|(&id, _)| id)
                    };
                    if let Some(id) = target_id {
                        match action.as_str() {
                            "minimize" => self.windows[&id].frame.minimize(),
                            "maximize" => self.windows[&id].frame.toggle_maximize(),
                            "close" => {
                                #[cfg(windows)]
                                self.windows[&id].frame.close();
                                #[cfg(unix)]
                                self.close(id);
                            }
                            _ => {}
                        }
                    }
                }
            }
            Notice::Page(id, Page::Crashed(reason)) => self.crashed(events, id, reason),
            // Chromium asks the page even when it has to close, and then takes any answer for a yes.
            Notice::Page(_, Page::Ask { .. }) if self.quitting => {}
            Notice::Page(id, Page::Ask { text, choice, answer }) => if let Some(state) = self.windows.get_mut(&id) {
                // The page waits for the answer, so it cannot give the pointer back.
                state.input.release();
                let window = state.window.clone();
                let yes = self.ask(&window, &text, choice, false);
                answer.cont(i32::from(yes), None);
            },
            Notice::Page(id, page) => if let Some(state) = self.windows.get_mut(&id) { state.page(page); },
        }
    }

    fn device_event(&mut self, _events: &ActiveEventLoop, _id: DeviceId, event: DeviceEvent) {
        if let DeviceEvent::MouseMotion { delta: (dx, dy) } = event {
            for state in self.windows.values_mut() {
                if state.input.holding() {
                    state.input.raw_motion(dx, dy);
                }
            }
        }
    }

    fn window_event(&mut self, events: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_))
            && let Some(window) = self.main.as_ref().filter(|w| w.id() == id)
        {
            self.options.placement.observe(window);
        }
        let Some((&key, state)) = self.windows.iter_mut().find(|(_, s)| s.window.id() == id) else {
            // Closed before Chromium had a page for it, which then closes at once.
            if matches!(event, WindowEvent::CloseRequested) && self.main.as_ref().is_some_and(|w| w.id() == id) {
                self.quit();
            }
            return;
        };
        match event {
            WindowEvent::CloseRequested => self.close(key),
            WindowEvent::Resized(size) => {
                #[cfg(unix)]
                if let Some(presenter) = &state.panel_presenter {
                    presenter.resize(size.width, size.height);
                }
                #[cfg(not(unix))]
                let _ = size;
                if let Err(error) = state.place(&self.vsync) { self.fail(events, error); }
            }
            WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. } => {
                #[cfg(unix)]
                if let Some(presenter) = &state.panel_presenter {
                    presenter.notify();
                }
                if let Err(error) = state.place(&self.vsync) { self.fail(events, error); }
            }
            WindowEvent::ThemeChanged(_) => {
                crate::backdrop(&state.window);
                state.frame.set_theme(state.window.theme() != Some(winit::window::Theme::Light));
            }
            event => state.input.send(event),
        }
    }

    #[cfg(target_os = "macos")]
    fn about_to_wait(&mut self, events: &ActiveEventLoop) {
        let now = Instant::now();
        let fallback_period = Duration::from_millis(16);
        if self.pump_at.is_some_and(|at| at <= now)
            || now.duration_since(self.last_pump) >= fallback_period
        {
            self.pump_at = None;
            self.last_pump = now;
            cef::do_message_loop_work();
        }
        if !self.quitting {
            let fallback = self.last_pump + fallback_period;
            let mut next = self.pump_at.map_or(fallback, |at| at.min(fallback));
            if let Some(flush) = self.flush_deadline {
                next = next.min(flush);
            }
            events.set_control_flow(ControlFlow::WaitUntil(next));
        }
    }
}

fn open_url(url: &str) {
    #[cfg(windows)]
    // SAFETY: both strings end with a zero and live through the call.
    unsafe {
        ShellExecuteW(None, w!("open"), &HSTRING::from(url), None, None, SW_SHOWNORMAL);
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

/// The OS preferred UI languages, first choice first.
#[cfg(windows)]
fn languages(bench: bool) -> Vec<String> {
    if bench && let Ok(list) = env::var("OIP_CEF_LANGUAGES") {
        return list.split(',').map(Into::into).collect();
    }
    let (mut count, mut length) = (0, 0);
    // SAFETY: without a buffer the call only counts. The buffer has that length.
    let names = unsafe {
        GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, null_mut(), &mut length);
        let mut names = vec![0; length as usize];
        if GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, names.as_mut_ptr(), &mut length) == 0 { names.clear(); }
        names
    };
    String::from_utf16_lossy(&names).split('\0').filter(|name| !name.is_empty()).map(Into::into).collect()
}

#[cfg(unix)]
fn languages(bench: bool) -> Vec<String> {
    if bench && let Ok(list) = env::var("OIP_CEF_LANGUAGES") {
        return list.split(',').map(Into::into).collect();
    }
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(raw) = env::var(var) {
            let base = raw.split(['.', '@']).next().unwrap_or("").trim();
            if !base.is_empty() && base != "C" && base != "POSIX" {
                return vec![base.replace('_', "-")];
            }
        }
    }
    Vec::new()
}

fn run(sandbox: *mut u8) -> Result<i32> {
    #[cfg(windows)]
    if sandbox.is_null() { return Err("CEF requires its Windows sandbox bootstrap".into()); }
    crate::link::check(env::args())?;
    let args = Args::new();
    cef::api_hash(cef::sys::CEF_API_VERSION_LAST, 0);
    let mut application = client::Application::new(None);
    let exit = cef::execute_process(Some(args.as_main_args()), Some(&mut application), sandbox);
    if exit >= 0 { return Ok(exit); }

    let options = Options::read()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    if options.installed() { crate::link::register(); }
    crate::platform::disable_power_throttling();
    let profile = options.profile()?;
    crate::legacy::clean(&profile);
    crate::update::start(options.bench.as_deref());
    let bench = options.bench.is_some();
    // Dropped files arrive through OLE, on the thread that owns the windows.
    #[cfg(windows)]
    unsafe { OleInitialize(None) }.map_err(|e| e.to_string())?;
    let events = EventLoop::<Notice>::with_user_event().build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        mac::install_cr_app_protocol();
        let proxy = events.create_proxy();
        mac::on_open(move |paths, link| { let _ = proxy.send_event(Notice::Relaunched(paths, link)); });
    }
    let mut application = client::Application::new(Some(events.create_proxy()));
    let languages = languages(bench);
    let settings = cef::Settings {
        locale: languages.first().map_or("", |first| first).into(),
        accept_language_list: languages.join(",").as_str().into(),
        windowless_rendering_enabled: 1,
        multi_threaded_message_loop: i32::from(!cfg!(target_os = "macos")),
        external_message_pump: i32::from(cfg!(target_os = "macos")),
        root_cache_path: profile.to_string_lossy().as_ref().into(),
        cache_path: profile.join("Default").to_string_lossy().as_ref().into(),
        log_file: profile.join("cef.log").to_string_lossy().as_ref().into(),
        log_severity: cef::LogSeverity::WARNING,
        remote_debugging_port: if bench || options.dev.is_some() {
            env::var("OIP_CEF_DEBUG_PORT").ok().and_then(|s| s.parse::<u16>().ok())
                .filter(|p| *p >= 1024).unwrap_or(0) as i32
        } else { 0 },
        ..Default::default()
    };
    if cef::initialize(Some(args.as_main_args()), Some(&settings), Some(&mut application), sandbox) == 0 {
        // One Chromium at a time can use the profile. It told the first one,
        // which came to the front.
        return match cef::get_exit_code() {
            code if code != cef::sys::cef_resultcode_t::CEF_RESULT_CODE_NORMAL_EXIT_PROCESS_NOTIFIED as i32 =>
                Err(format!("Chromium initialization failed ({code})")),
            _ => Ok(0),
        };
    }
    let mut shell = Shell {
        options, vsync: vsync::Vsync::new(), main_frame: None, main: None, events: events.create_proxy(), windows: HashMap::new(),
        pending_chrome: HashSet::new(), pending_open: Vec::new(), pending_link: None,
        failure: None, crashed: None, serial: 0, flushing: false, flush_deadline: None,
        #[cfg(target_os = "macos")]
        pump_at: None,
        #[cfg(target_os = "macos")]
        last_pump: Instant::now(),
        quitting: false,
    };
    let result = events.run_app(&mut shell).map_err(|e| e.to_string());
    let failure = shell.failure.take();
    drop(shell);
    legacy::stop();
    update::stop();
    cef::shutdown();
    result?;
    if let Some(error) = failure { return Err(error); }
    if let Some(update) = crate::update::current() { update.install(); }
    Ok(0)
}

// CEF's Windows bootstrap passes the sandbox to the main and
// child processes. The signature is defined by cef_sandbox_win.h.
#[cfg(windows)]
#[unsafe(no_mangle)]
pub extern "C" fn RunWinMain(
    _instance: *mut c_void, _cmd: *mut u16, _show: i32, sandbox: *mut u8, _version: *mut c_void,
) -> i32 {
    // Started again as an administrator, only to add addresses for the network cameras.
    if let Some(code) = oip_gige::addresses::helper() {
        return code;
    }
    match run(sandbox) {
        Ok(code) => code,
        Err(error) => {
            if let Ok(options) = Options::read() && let Some(dir) = options.bench {
                let _ = std::fs::write(dir.join(format!("error-{}", std::process::id())), &error);
            }
            crate::report(&error);
            1
        }
    }
}

/// Entrypoint for macOS and Linux executables.
#[cfg(unix)]
pub fn run_main() -> i32 {
    match run(std::ptr::null_mut()) {
        Ok(code) => code,
        Err(error) => {
            if let Ok(options) = Options::read() && let Some(dir) = options.bench {
                let _ = std::fs::write(dir.join(format!("error-{}", std::process::id())), &error);
            }
            crate::report(&error);
            1
        }
    }
}
