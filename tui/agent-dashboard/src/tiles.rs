use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet, VecDeque};

pub const MAX_TILES: u8 = 7;
const KEEP_NUMBER_MS: u64 = 30_000;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub number: u8,
    pub seen_at: u64,
}

pub type Memory = BTreeMap<String, Entry>;

/// Whether both memories give the same numbers to the same keys (seen_at aside).
pub fn same_numbers(a: &Memory, b: &Memory) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|((ka, ea), (kb, eb))| ka == kb && ea.number == eb.number)
}

pub fn number_tiles(
    previous: &Memory,
    candidates: &[String],
    now: u64,
) -> (Memory, Vec<(u8, String)>) {
    let mut numbers = BTreeMap::new();
    let mut used = HashSet::new();
    for id in candidates {
        if let Some(entry) = previous.get(id)
            && (1..=MAX_TILES).contains(&entry.number)
            && used.insert(entry.number)
        {
            numbers.insert(id.clone(), entry.number);
        }
    }
    let mut reserved = used.clone();
    let kept: Memory = previous
        .iter()
        .filter(|(id, entry)| {
            !numbers.contains_key(*id)
                && (1..=MAX_TILES).contains(&entry.number)
                && now.saturating_sub(entry.seen_at) < KEEP_NUMBER_MS
                && reserved.insert(entry.number)
        })
        .map(|(key, entry)| (key.clone(), *entry))
        .collect();
    let mut held: Vec<_> = kept.values().copied().collect();
    held.sort_by_key(|entry| (entry.seen_at, entry.number));
    let mut free: VecDeque<_> = (1..=MAX_TILES)
        .filter(|number| !reserved.contains(number))
        .chain(held.iter().map(|entry| entry.number))
        .collect();
    for id in candidates {
        if !numbers.contains_key(id)
            && let Some(number) = free.pop_front()
        {
            used.insert(number);
            numbers.insert(id.clone(), number);
        }
    }
    let mut shown: Vec<_> = numbers
        .iter()
        .map(|(key, number)| (*number, key.clone()))
        .collect();
    shown.sort_unstable();
    let memory = numbers
        .into_iter()
        .map(|(key, number)| {
            (
                key,
                Entry {
                    number,
                    seen_at: now,
                },
            )
        })
        .chain(
            kept.into_iter()
                .filter(|(_, entry)| !used.contains(&entry.number)),
        )
        .collect();
    (memory, shown)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ids(ids: &str) -> Vec<String> {
        ids.chars().map(|id| id.to_string()).collect()
    }

    #[test]
    fn uses_lowest_free_number_after_retention_expires() {
        let (previous, _) = number_tiles(&Memory::new(), &ids("ABC"), 0);
        let (held, before) = number_tiles(&previous, &ids("BCD"), 29_999);
        assert_eq!(held["A"].number, 1);
        assert_eq!(before, [(2, "B".into()), (3, "C".into()), (4, "D".into())]);
        let (_, shown) = number_tiles(&previous, &ids("BCD"), 30_000);
        assert_eq!(shown, [(1, "D".into()), (2, "B".into()), (3, "C".into())]);
    }

    #[test]
    fn prioritizes_free_slots_then_reuses_oldest_and_overflows() {
        let (previous, _) = number_tiles(&Memory::new(), &ids("AX"), 0);
        let (previous, _) = number_tiles(&previous, &ids("A"), 5_000);
        let (held, shown) = number_tiles(&previous, &ids("BC"), 10_000);
        assert_eq!(shown, [(3, "B".into()), (4, "C".into())]);
        assert_eq!(held["A"].number, 1);
        let (_, shown) = number_tiles(&previous, &ids("BCDEFGHI"), 10_000);
        assert_eq!(
            shown
                .iter()
                .map(|(_, key)| key.as_str())
                .collect::<Vec<_>>(),
            ["H", "G", "B", "C", "D", "E", "F"]
        );
    }
}
