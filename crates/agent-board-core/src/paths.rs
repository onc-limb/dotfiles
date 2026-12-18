pub fn path_key(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() { "/" } else { trimmed }
}

#[cfg(test)]
mod tests {
    #[test]
    fn normalizes_only_trailing_slashes() {
        assert_eq!(super::path_key("/a//b///"), "/a//b");
        assert_eq!(super::path_key("///"), "/");
    }
}
