/* Loaded with LD_PRELOAD by the tests that run the real server without
 * privileges, never built into it or into the package. Reports the owner that a
 * test recorded for a file, as "uid:gid" in $MACRO_SERVER_TEST_OWNERS/<inode>,
 * and records there the owner that the host gives to a file.
 * Everything else comes from the kernel. The Rust standard library reads all
 * metadata with statx. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

int statx(int directory, const char *restrict path, int flags, unsigned int mask,
          struct statx *restrict result) {
    long status = syscall(SYS_statx, directory, path, flags, mask, result);
    const char *owners = getenv("MACRO_SERVER_TEST_OWNERS");
    if (status != 0 || !owners) return (int)status;

    int saved = errno;
    char name[4096];
    snprintf(name, sizeof name, "%s/%llu", owners, (unsigned long long)result->stx_ino);
    FILE *record = fopen(name, "re");
    if (record) {
        unsigned int uid, gid;
        if (fscanf(record, "%u:%u", &uid, &gid) != 2) abort();
        result->stx_uid = uid;
        result->stx_gid = gid;
        fclose(record);
    }
    errno = saved;
    return 0;
}

int lchown(const char *path, uid_t uid, gid_t gid) {
    const char *owners = getenv("MACRO_SERVER_TEST_OWNERS");
    struct stat status;
    if (!owners) return (int)syscall(SYS_fchownat, AT_FDCWD, path, uid, gid, AT_SYMLINK_NOFOLLOW);
    if (lstat(path, &status) != 0) return -1;

    char name[4096];
    snprintf(name, sizeof name, "%s/%llu", owners, (unsigned long long)status.st_ino);
    FILE *record = fopen(name, "we");
    if (!record) return -1;
    fprintf(record, "%u:%u\n", uid, gid);
    return fclose(record);
}
