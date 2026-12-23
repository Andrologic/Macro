// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // A former Chrome connector may still be registered with the browser. Chrome
    // starts it with the extension origin first; it must not open the application.
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg.to_string_lossy().starts_with("chrome-extension://"))
    {
        std::process::exit(1);
    }
    match macro_lib::initialize_agsdl_content_helper() {
        Ok(Some(code)) => std::process::exit(code),
        Ok(None) => {}
        Err(_) => std::process::exit(1),
    }
    macro_lib::run()
}
