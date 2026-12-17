use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn timestamp(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .map(|ms| ms / 1000)
        .or_else(|| iso(value.as_str()?))
}

pub fn offset(text: &str) -> Option<i64> {
    let sign = match text.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let hours: i64 = text.get(1..3)?.parse().ok()?;
    let minutes: i64 = match text.len() {
        5 => text.get(3..5)?,
        6 if text.as_bytes()[3] == b':' => text.get(4..6)?,
        _ => return None,
    }
    .parse()
    .ok()?;
    (hours < 24 && minutes < 60).then_some(sign * (hours * 3600 + minutes * 60))
}

pub fn iso(value: &str) -> Option<u64> {
    let bytes = value.as_bytes();
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }
    let number = |start, end| {
        let part = value.get(start..end)?;
        part.bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| part.parse::<i64>().ok())
            .flatten()
    };
    let y = number(0, 4)?;
    let m = number(5, 7)?;
    let d = number(8, 10)?;
    let hour = number(11, 13)?;
    let minute = number(14, 16)?;
    let second = number(17, 19)?;
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days_in_month = match m {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return None,
    };
    if !(1..=days_in_month).contains(&d) || hour >= 24 || minute >= 60 || second >= 60 {
        return None;
    }
    let suffix = value.get(19..)?;
    let suffix = if let Some(fraction) = suffix.strip_prefix('.') {
        let suffix = fraction.trim_start_matches(|c: char| c.is_ascii_digit());
        if suffix.len() == fraction.len() {
            return None;
        }
        suffix
    } else {
        suffix
    };
    let zone = match suffix {
        "Z" | "" => 0,
        _ => offset(suffix)?,
    };
    let year = y - i64::from(m <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let month = if m > 2 { m - 3 } else { m + 9 };
    let day = era * 146097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100
        + (153 * month + 2) / 5
        + d
        - 1
        - 719468;
    (day * 86400 + hour * 3600 + minute * 60 + second - zone)
        .try_into()
        .ok()
}

pub fn clock(seconds: u64, offset: i64) -> String {
    let local = (seconds as i64 + offset).rem_euclid(86400);
    format!(
        "{:02}:{:02}:{:02}",
        local / 3600,
        local / 60 % 60,
        local % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_milliseconds_iso_and_zone_boundaries() {
        assert_eq!(iso("1970-01-01T09:00:01.123+09:00"), Some(1));
        assert_eq!(iso("2000-02-29T00:00:00Z"), Some(951782400));
        assert_eq!(iso("2025-02-29T00:00:00Z"), None);
        assert_eq!(timestamp(&serde_json::json!(8242)), Some(8));
        assert_eq!(clock(1, -60), "23:59:01");
    }
}
