pub fn check_signature_changed() -> bool {
    false
}

pub fn ax_is_trusted(_prompt: bool) -> bool {
    true
}

pub fn request_accessibility(_identifier: &str) -> bool {
    true
}

pub fn reset_input_monitoring(_identifier: &str) {}
