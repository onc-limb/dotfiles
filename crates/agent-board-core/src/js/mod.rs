use serde::Serialize;
use serde_json::Value;
use std::cmp::Ordering;

pub(crate) fn whitespace(ch: char) -> bool {
    matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
        '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub(crate) fn trim(text: &str) -> &str {
    text.trim_matches(whitespace)
}

pub(crate) fn non_blank(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !trim(text).is_empty())
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        _ => true,
    }
}

pub(crate) fn compare(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

pub(crate) fn entries(object: &serde_json::Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut entries: Vec<_> = object.iter().collect();
    entries.sort_by_key(|(key, _)| {
        key.parse::<u32>()
            .ok()
            .filter(|number| *number < u32::MAX && number.to_string() == **key)
    });
    let first_index = entries.partition_point(|(key, _)| {
        !key.parse::<u32>()
            .is_ok_and(|number| number < u32::MAX && number.to_string() == **key)
    });
    entries.rotate_left(first_index);
    entries
}

pub(crate) fn wire(value: impl Serialize) -> Value {
    fn normalize(value: &mut Value) {
        match value {
            Value::Array(values) => values.iter_mut().for_each(normalize),
            Value::Object(values) => values.values_mut().for_each(normalize),
            Value::Number(number) if number.is_f64() => {
                if let Some(float) = number.as_f64()
                    && float.fract() == 0.0
                    && float.abs() < 1e21
                    && let Ok(integer) = format!("{:.0}", if float == 0.0 { 0.0 } else { float })
                        .parse::<serde_json::Number>()
                {
                    *number = integer;
                }
            }
            _ => {}
        }
    }
    let mut value = serde_json::to_value(value).expect("protocol values serialize");
    normalize(&mut value);
    value
}

pub(crate) fn timestamp(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| iso(value.as_str()?))
}

pub(crate) fn iso(value: &str) -> Option<f64> {
    let digits = |part: &str| {
        (!part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse::<i64>().ok())
            .flatten()
    };
    let (date, time) = value.split_once(['T', 't', ' ']).unwrap_or((value, ""));
    let (sign, date) = match date.strip_prefix('-') {
        Some(date) => (-1, date),
        None => (1, date.strip_prefix('+').unwrap_or(date)),
    };
    let mut parts = date.split('-');
    let y = sign * digits(parts.next()?)?;
    let m = parts.next().map_or(Some(1), digits)?;
    let d = parts.next().map_or(Some(1), digits)?;
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let mut local = false;
    let (mut hour, mut minute, mut second, mut fraction, mut offset) = (0, 0, 0, 0, 0);
    if !time.is_empty() {
        let explicit_utc = time.ends_with(['Z', 'z']);
        let time = time.strip_suffix(['Z', 'z']).unwrap_or(time);
        let (clock, zone) = time
            .find(['+', '-'])
            .map_or((time, ""), |index| time.split_at(index));
        local = !explicit_utc && zone.is_empty();
        if let Some(sign) = zone.as_bytes().first() {
            let h = digits(zone.get(1..3)?)?;
            let mm = digits(zone.get(3..)?.strip_prefix(':').unwrap_or(zone.get(3..)?))?;
            if h > 23 || mm > 59 {
                return None;
            }
            offset = if *sign == b'-' { -1 } else { 1 } * (h * 60 + mm);
        }
        let clock = clock.split_once('.').map_or(clock, |(clock, part)| {
            let mut padded: String = part.chars().take(3).collect();
            while padded.len() < 3 {
                padded.push('0');
            }
            fraction = digits(&padded).unwrap_or(-1);
            clock
        });
        let mut clock = clock.split(':');
        hour = digits(clock.next()?)?;
        minute = digits(clock.next()?)?;
        second = clock.next().map_or(Some(0), digits)?;
        if clock.next().is_some()
            || hour > 24
            || minute > 59
            || second > 59
            || fraction < 0
            || (hour == 24 && (minute != 0 || second != 0 || fraction != 0))
        {
            return None;
        }
    }
    if y.abs() > 275_761 {
        return None;
    }
    if local {
        let ms = local_seconds(y, m, d, hour, minute, second) * 1000 + fraction;
        return (ms.abs() <= 8_640_000_000_000_000).then_some(ms as f64);
    }
    let year = y - i64::from(m <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let month = if m > 2 { m - 3 } else { m + 9 };
    let day = era * 146097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100
        + (153 * month + 2) / 5
        + d
        - 1
        - 719468;
    let ms = (((day * 24 + hour) * 60 + minute - offset) * 60 + second) * 1000 + fraction;
    (ms.abs() <= 8_640_000_000_000_000).then_some(ms as f64)
}

pub(crate) fn is_iso(value: &Value) -> bool {
    value.as_str().is_some_and(|value| {
        let bytes = value.as_bytes();
        bytes
            .get(0..4)
            .is_some_and(|part| part.iter().all(u8::is_ascii_digit))
            && bytes.get(4) == Some(&b'-')
            && bytes.get(7) == Some(&b'-')
            && bytes.get(10) == Some(&b'T')
            && iso(value).is_some()
    })
}

pub(crate) fn normalize_path(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            _ => parts.push(part),
        }
    }
    let suffix = parts.join("/");
    if absolute {
        format!("/{suffix}")
    } else if suffix.is_empty() {
        ".".into()
    } else {
        suffix
    }
}

pub(crate) fn js_number(value: &Value) -> f64 {
    match value {
        Value::Null | Value::Bool(false) => 0.0,
        Value::Bool(true) => 1.0,
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => {
            let text = trim(text);
            if text.is_empty() {
                return 0.0;
            }
            for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
                if let Some(digits) = text.to_ascii_lowercase().strip_prefix(prefix) {
                    return u64::from_str_radix(digits, radix)
                        .map_or(f64::NAN, |value| value as f64);
                }
            }
            text.parse().unwrap_or(f64::NAN)
        }
        Value::Array(values) if values.is_empty() => 0.0,
        Value::Array(values) if values.len() == 1 && !values[0].is_boolean() => {
            js_number(&values[0])
        }
        _ => f64::NAN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dates_and_json_follow_javascript_conventions() {
        assert_eq!(iso("1970-01-01T09:00:01.1239+09:00"), Some(1123.0));
        assert_eq!(iso("2026-01-15T00:00:00.000Z"), Some(1768435200000.0));
        assert_eq!(wire(json!({"n": 5.0, "z": -0.0})), json!({"n": 5, "z": 0}));
        assert_eq!(normalize_path("/a/../b/./"), "/b");
        assert_eq!(trim("\u{feff}a\u{a0}"), "a");
        let input = json!({"b": 1, "10": 1, "2": 1, "a": 1});
        assert_eq!(
            entries(input.as_object().unwrap())
                .into_iter()
                .map(|(key, _)| key.as_str())
                .collect::<Vec<_>>(),
            ["2", "10", "b", "a"]
        );
    }
}

// ICU's default ASCII collation orders punctuation ahead of digits and letters.
// Case is a secondary comparison after the entire case-insensitive string.
pub(crate) fn compare_pane_keys(left: &str, right: &str) -> Ordering {
    const ASCII_ORDER: &[u8] =
        b"\t\n\x0b\x0c\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";
    let weight = |byte: u8| {
        ASCII_ORDER
            .iter()
            .position(|&rank| rank == byte.to_ascii_lowercase())
            .unwrap_or(ASCII_ORDER.len() + usize::from(byte))
    };
    left.bytes()
        .map(weight)
        .cmp(right.bytes().map(weight))
        .then_with(|| {
            left.bytes()
                .map(|byte| byte.is_ascii_uppercase())
                .cmp(right.bytes().map(|byte| byte.is_ascii_uppercase()))
        })
}

#[repr(C)]
struct LocalTime {
    second: std::ffi::c_int,
    minute: std::ffi::c_int,
    hour: std::ffi::c_int,
    day: std::ffi::c_int,
    month: std::ffi::c_int,
    year: std::ffi::c_int,
    weekday: std::ffi::c_int,
    year_day: std::ffi::c_int,
    is_dst: std::ffi::c_int,
    offset: std::ffi::c_long,
    zone: *const std::ffi::c_char,
}

unsafe extern "C" {
    fn mktime(time: *mut LocalTime) -> std::ffi::c_long;
}

fn local_seconds(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> i64 {
    let mut time = LocalTime {
        second: second as _,
        minute: minute as _,
        hour: hour as _,
        day: day as _,
        month: (month - 1) as _,
        year: (year - 1900) as _,
        weekday: 0,
        year_day: 0,
        is_dst: -1,
        offset: 0,
        zone: std::ptr::null(),
    };
    // SAFETY: LocalTime has the C struct tm layout on the supported 64-bit Unix targets.
    // The input year is bounded and the buffer is exclusively borrowed by this call.
    unsafe { mktime(&mut time) as i64 }
}
