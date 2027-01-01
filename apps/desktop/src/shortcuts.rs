//! Keys pressed in WebView2 bypass Tauri's native menu message loop. Listen once per controller,
//! including the game's own view, without giving game pages access to shell commands.

use tauri::Manager;
use webview2_com::{AcceleratorKeyPressedEventHandler, Microsoft::Web::WebView2::Win32::COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN};
use windows::Win32::UI::Input::KeyboardAndMouse::*;

fn action(key: VIRTUAL_KEY, ctrl: bool, shift: bool) -> Option<&'static str> {
    Some(match (ctrl, shift, key) {
        (false, false, VK_F11) => "fullscreen",
        (true, true, VK_N) => "new-window",
        (true, false, VK_OEM_COMMA) => "settings",
        (true, false, VK_W) => "close-window",
        (true, false, VK_Q) => "quit",
        (true, false, VK_R) => "reload",
        (true, true, VK_R) => "force-reload",
        (true, true, VK_I) => "devtools",
        (true, false, VK_0) => "zoom-reset",
        (true, false, VK_OEM_PLUS) => "zoom-in",
        (true, false, VK_OEM_MINUS) => "zoom-out",
        _ => return None,
    })
}

pub fn install(view: tauri::Webview) {
    let app = view.app_handle().clone();
    let label = view.window_ref().label().to_owned();
    // SAFETY: the controller and event args are used only on the UI thread, within their callbacks.
    // The controller releases the handler on close. Do not capture the view itself.
    let result = view.with_webview(move |platform| unsafe {
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = Default::default();
            args.KeyEventKind(&mut kind)?;
            let down = |key: VIRTUAL_KEY| GetKeyState(i32::from(key.0)) < 0;
            if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN || down(VK_MENU) || down(VK_LWIN) || down(VK_RWIN) {
                return Ok(());
            }
            let mut key = 0;
            args.VirtualKey(&mut key)?;
            let Some(command) = action(VIRTUAL_KEY(key as u16), down(VK_CONTROL), down(VK_SHIFT)) else { return Ok(()) };
            args.SetHandled(true)?;
            let mut status = Default::default();
            args.PhysicalKeyStatus(&mut status)?;
            if !status.WasKeyDown.as_bool() {
                // WebView2 calls us synchronously. Queue window operations after the callback returns.
                let app = app.clone();
                let label = label.clone();
                tauri::async_runtime::spawn(async move {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || super::menu_action(&handle, command, Some(&label)));
                });
            }
            Ok(())
        }));
        let mut token = 0;
        if let Err(error) = platform.controller().add_AcceleratorKeyPressed(&handler, &mut token) {
            eprintln!("Could not register WebView2 shortcuts: {error}");
        }
    });
    if let Err(error) = result {
        eprintln!("Could not access WebView2 for shortcuts: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_chords_leave_game_and_page_keys_alone() {
        assert_eq!(action(VK_OEM_PLUS, true, false), Some("zoom-in"));
        assert_eq!(action(VK_F11, false, false), Some("fullscreen"));
        assert_eq!(action(VK_N, true, true), Some("new-window"));
        assert_eq!(action(VK_N, true, false), None);
        assert_eq!(action(VK_W, true, false), Some("close-window"));
        assert_eq!(action(VK_R, true, true), Some("force-reload"));
        assert_eq!(action(VK_W, false, false), None);
        assert_eq!(action(VK_W, true, true), None);
        assert_eq!(action(VK_K, true, false), None);
    }
}
