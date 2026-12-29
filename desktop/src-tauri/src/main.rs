#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    hydra_companion_lib::win_api::harden_dll_search_path();
    hydra_companion_lib::run();
}
