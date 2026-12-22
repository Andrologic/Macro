//! Read-only view of what a run left in its working folder. Callers name the
//! run and a path relative to its folder, never the folder itself.
use crate::{
    core::error::BackendError,
    fs::{
        dto::{DirEntryDto, FileContentDto},
        operations::{list_dir_internal, read_file_internal},
    },
};
use sqlx::SqlitePool;
use std::path::{Component, Path, PathBuf};

async fn folder(pool: &SqlitePool, system_start_id: &str) -> Result<PathBuf, BackendError> {
    let unavailable = || BackendError::FilesystemNotFound {
        message: "RUN_FOLDER_UNAVAILABLE".into(),
    };
    let folder = PathBuf::from(
        super::read_folder(pool, system_start_id)
            .await
            .map_err(|_| unavailable())?,
    );
    // Launch retained the canonical folder. A link put in its place is not that folder.
    if !folder.is_dir() || folder.canonicalize().ok().as_ref() != Some(&folder) {
        return Err(unavailable());
    }
    Ok(folder)
}

fn relative(path: &str) -> Result<String, BackendError> {
    if Path::new(path)
        .components()
        .all(|part| matches!(part, Component::Normal(_)))
    {
        return Ok(if path.is_empty() { "." } else { path }.into());
    }
    Err(BackendError::Validation(
        "Run files are read by their path inside the run folder".into(),
    ))
}

pub(crate) async fn list(
    pool: &SqlitePool,
    system_start_id: &str,
    path: &str,
) -> Result<Vec<DirEntryDto>, BackendError> {
    let folder = folder(pool, system_start_id).await?;
    let mut entries = list_dir_internal(&folder, relative(path)?, None, None, None, None).await?;
    for entry in &mut entries {
        // The interface sends this path back: keep it relative to the run folder.
        entry.relative_path = Path::new(path)
            .join(&entry.name)
            .to_string_lossy()
            .into_owned();
        entry.path.clone_from(&entry.relative_path);
    }
    Ok(entries)
}

pub(crate) async fn read(
    pool: &SqlitePool,
    system_start_id: &str,
    path: &str,
) -> Result<FileContentDto, BackendError> {
    read_file_internal(&folder(pool, system_start_id).await?, relative(path)?, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    async fn run_in(folder: &Path, database: &Path) -> SqlitePool {
        let pool = crate::db::create_pool(database).await.unwrap();
        let mut connection = pool.acquire().await.unwrap();
        // Only the folder lookup matters here, not the launch it belongs to.
        sqlx::query("PRAGMA foreign_keys=OFF")
            .execute(&mut *connection)
            .await
            .unwrap();
        super::super::migrate(&mut connection).await.unwrap();
        sqlx::query(
            "INSERT INTO architect_launch_runs
             VALUES ('run-1','desk',1,hex(zeroblob(32)),NULL,?,0,'{}')",
        )
        .bind(folder.to_str().unwrap())
        .execute(&mut *connection)
        .await
        .unwrap();
        sqlx::query("PRAGMA foreign_keys=ON")
            .execute(&mut *connection)
            .await
            .unwrap();
        drop(connection);
        pool
    }

    #[tokio::test]
    async fn a_run_shows_its_own_files_by_relative_path() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let folder = root.join("run");
        fs::create_dir_all(folder.join("reports")).unwrap();
        fs::write(folder.join("reports/summary.md"), "# Done").unwrap();
        let pool = run_in(&folder, &root.join("runs.db")).await;

        let top = list(&pool, "run-1", "").await.unwrap();
        assert_eq!(top.len(), 1);
        assert_eq!((&*top[0].path, &*top[0].kind), ("reports", "directory"));
        let reports = list(&pool, "run-1", &top[0].path).await.unwrap();
        let expected = Path::new("reports").join("summary.md");
        assert_eq!(Path::new(&reports[0].path), expected);
        let file = read(&pool, "run-1", &reports[0].path).await.unwrap();
        assert_eq!(file.content, "# Done");

        assert!(list(&pool, "another-run", "").await.is_err());
        fs::remove_dir_all(&folder).unwrap();
        let missing = list(&pool, "run-1", "").await.unwrap_err();
        assert!(missing.to_string().contains("RUN_FOLDER_UNAVAILABLE"));
    }

    #[tokio::test]
    async fn a_run_never_reads_outside_its_folder() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let folder = root.join("run");
        fs::create_dir(&folder).unwrap();
        let secret = root.join("secret.txt");
        fs::write(&secret, "private").unwrap();
        let pool = run_in(&folder, &root.join("runs.db")).await;

        for path in [
            "../secret.txt",
            "a/../../secret.txt",
            secret.to_str().unwrap(),
        ] {
            assert!(read(&pool, "run-1", path).await.is_err(), "{path}");
        }
        for path in ["..", root.to_str().unwrap()] {
            assert!(list(&pool, "run-1", path).await.is_err(), "{path}");
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(&secret, folder.join("link.txt")).unwrap();
            symlink(&root, folder.join("parent")).unwrap();
            assert!(read(&pool, "run-1", "link.txt").await.is_err());
            assert!(read(&pool, "run-1", "parent/secret.txt").await.is_err());
            assert!(list(&pool, "run-1", "parent").await.is_err());

            // Replacing the folder itself by a link does not move the view.
            fs::remove_dir_all(&folder).unwrap();
            symlink(&root, &folder).unwrap();
            assert!(list(&pool, "run-1", "").await.is_err());
            assert!(read(&pool, "run-1", "secret.txt").await.is_err());
        }
    }
}
