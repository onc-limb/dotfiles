use serde_json::{Value, json};
use std::fs;
use std::path::Path;

use crate::{
    Root, RootKind,
    js::trim,
    model::{parse_roots_setting, root_for_path},
    paths::path_key,
};

const NO_FILE: &str = "プラグイン設定の「ボードのファイル」に、.agentboard ファイルのパスを 1 行に 1 つずつ入れてください";

struct BoardFile {
    path: String,
    scope: Option<RootKind>,
    root: Option<usize>,
    unmatched: bool,
}

impl BoardFile {
    fn parse(path: String, text: &str, roots: &[Root]) -> Self {
        let first = trim(text.split('\n').next().unwrap_or_default());
        let name = first.to_lowercase();
        let (scope, root) = match name.as_str() {
            "work" => (Some(RootKind::Work), None),
            "private" => (Some(RootKind::Private), None),
            _ => {
                let root = roots
                    .iter()
                    .position(|root| trim(&root.name).to_lowercase() == name);
                (root.map(|index| roots[index].kind), root)
            }
        };
        Self {
            path,
            scope,
            root,
            unmatched: scope.is_none() && !first.is_empty(),
        }
    }
}

pub(crate) struct BoardFiles {
    roots: Vec<Root>,
    boards: Vec<BoardFile>,
}

pub(crate) fn load_board_files(settings: &Value, home: &Path) -> Result<BoardFiles, &'static str> {
    let home = home.to_string_lossy();
    let paths: Vec<_> = settings["boardFile"]
        .as_str()
        .unwrap_or_default()
        .split('\n')
        .map(trim)
        .map(|line| match line.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
            _ => line.to_owned(),
        })
        .filter(|line| line.starts_with('/') && line.ends_with(".agentboard"))
        .collect();
    if paths.is_empty() {
        return Err(NO_FILE);
    }
    let (roots, _) = parse_roots_setting(settings["roots"].as_str().unwrap_or_default(), &home);
    let boards: Vec<_> = paths
        .into_iter()
        .filter_map(|path| {
            let text = fs::read(&path).ok()?;
            Some(BoardFile::parse(
                path,
                &String::from_utf8_lossy(&text),
                &roots,
            ))
        })
        .collect();
    if boards.is_empty() {
        return Err("ボードのファイルが見つかりません");
    }
    Ok(BoardFiles { roots, boards })
}

pub(crate) fn open_target(
    workspaces: &[Value],
    workspace_id: Option<&str>,
    files: BoardFiles,
) -> Value {
    let BoardFiles { roots, boards } = files;
    let workspaces: Vec<_> = workspaces
        .iter()
        .filter_map(|ws| Some((ws["id"].as_str()?, ws["path"].as_str()?)))
        .collect();
    let focused = workspaces
        .iter()
        .find(|(id, _)| Some(*id) == workspace_id)
        .and_then(|(_, path)| root_for_path(&roots, path));
    let root_index =
        focused.and_then(|root| roots.iter().position(|item| std::ptr::eq(item, root)));
    let board = root_index
        .and_then(|index| boards.iter().find(|board| board.root == Some(index)))
        .or_else(|| {
            focused.and_then(|root| {
                boards
                    .iter()
                    .find(|board| board.root.is_none() && board.scope == Some(root.kind))
            })
        })
        .or_else(|| {
            boards
                .iter()
                .find(|board| board.scope.is_none() && !board.unmatched)
        })
        .unwrap_or(&boards[0]);

    let owner = workspaces
        .iter()
        .rev()
        .filter_map(|(id, path)| {
            let relative = board.path.strip_prefix(path_key(path))?.strip_prefix('/')?;
            Some((id, path, relative))
        })
        .max_by_key(|(_, path, _)| path.encode_utf16().count());
    match owner {
        Some((id, _, relative)) => json!({"workspaceId": id, "path": relative}),
        None => json!({"message": "ボードのファイルを含むワークスペースが Orca にありません"}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reserved_scope_takes_precedence_and_duplicate_root_names_use_the_first_root() {
        let (roots, _) = parse_roots_setting(
            "work | private | /a\nExample | work | /b\nexample | private | /c",
            "/home/example",
        );
        let scope = BoardFile::parse("board.agentboard".into(), " work\r\n", &roots);
        assert_eq!(scope.scope, Some(RootKind::Work));
        assert_eq!(scope.root, None);
        let named = BoardFile::parse("board.agentboard".into(), " example\r\n", &roots);
        assert_eq!(named.scope, Some(RootKind::Work));
        assert_eq!(named.root, Some(1));
        assert!(BoardFile::parse("board.agentboard".into(), "unknown", &roots).unmatched);
    }
}
