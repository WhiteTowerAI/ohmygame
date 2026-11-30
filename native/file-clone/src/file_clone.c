// Clones a file: the copy shares the original's blocks on disk until either is changed, so it takes no room and no
// time to make. Checkpoints use it to keep the content of files, and to put it back.
//
// clone(source, target) resolves to true when the file was cloned, and to false when the file system cannot clone it
// here, such as across volumes or on one that keeps no shared blocks: the caller then copies it instead. `target` must
// not exist. Any other failure rejects with the system's error code.
//
// macOS: clonefile(2), on APFS.
// Windows: FSCTL_DUPLICATE_EXTENTS_TO_FILE, on ReFS and Dev Drive.
// Elsewhere it never clones; on Linux, Node's copyFile with COPYFILE_FICLONE_FORCE already does.

#define NAPI_VERSION 8
#include <node_api.h>
#include <stdlib.h>
#include <string.h>

#if defined(__APPLE__)
#include <errno.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winioctl.h>
#endif

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
#if defined(_WIN32)
  wchar_t* source;
  wchar_t* target;
#else
  char* source;
  char* target;
#endif
  int cloned;
  // A system error code when the clone failed for a reason other than that it cannot be done here.
  const char* failure;
  long code;
} CloneJob;

#if defined(__APPLE__)
static void clone_file(CloneJob* job) {
  if (clonefile(job->source, job->target, CLONE_NOFOLLOW | CLONE_NOOWNERCOPY) == 0) {
    job->cloned = 1;
    return;
  }
  switch (errno) {
    case ENOTSUP:
    case EXDEV:
    case ENOSYS:
      return;
    case EEXIST:
      job->failure = "EEXIST";
      break;
    case ENOENT:
      job->failure = "ENOENT";
      break;
    case EACCES:
      job->failure = "EACCES";
      break;
    case EPERM:
      job->failure = "EPERM";
      break;
    case ENOSPC:
      job->failure = "ENOSPC";
      break;
    default:
      job->failure = "EIO";
      break;
  }
  job->code = errno;
}
#elif defined(_WIN32)
static void fail_windows(CloneJob* job, DWORD error) {
  job->code = (long)error;
  switch (error) {
    case ERROR_FILE_EXISTS:
    case ERROR_ALREADY_EXISTS:
      job->failure = "EEXIST";
      break;
    case ERROR_FILE_NOT_FOUND:
    case ERROR_PATH_NOT_FOUND:
      job->failure = "ENOENT";
      break;
    case ERROR_ACCESS_DENIED:
      job->failure = "EACCES";
      break;
    case ERROR_SHARING_VIOLATION:
    case ERROR_LOCK_VIOLATION:
      job->failure = "EBUSY";
      break;
    case ERROR_DISK_FULL:
      job->failure = "ENOSPC";
      break;
    default:
      job->failure = "EIO";
      break;
  }
}

static void clone_file(CloneJob* job) {
  // Other programs may go on writing the file, as they may while it is read: a change shows when its times are
  // compared afterwards.
  HANDLE source = CreateFileW(job->source, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (source == INVALID_HANDLE_VALUE) {
    DWORD error = GetLastError();
    // A file another program holds in a way that leaves it no room is copied instead, as reading it does.
    if (error != ERROR_SHARING_VIOLATION && error != ERROR_LOCK_VIOLATION) fail_windows(job, error);
    return;
  }
  DWORD flags = 0;
  if (!GetVolumeInformationByHandleW(source, NULL, 0, NULL, NULL, &flags, NULL, 0) ||
      !(flags & FILE_SUPPORTS_BLOCK_REFCOUNTING)) {
    CloseHandle(source);
    return;
  }
  FILE_STANDARD_INFO standard;
  FILE_BASIC_INFO basic;
  if (!GetFileInformationByHandleEx(source, FileStandardInfo, &standard, sizeof(standard)) ||
      !GetFileInformationByHandleEx(source, FileBasicInfo, &basic, sizeof(basic))) {
    fail_windows(job, GetLastError());
    CloseHandle(source);
    return;
  }
  // Both files must be on the same volume; the target is made beside where the caller wants it, so a different
  // volume shows when the duplication fails, and leads to a copy.
  HANDLE target = CreateFileW(job->target, GENERIC_READ | GENERIC_WRITE | DELETE, 0, NULL, CREATE_NEW,
                              FILE_ATTRIBUTE_NORMAL, NULL);
  if (target == INVALID_HANDLE_VALUE) {
    fail_windows(job, GetLastError());
    CloseHandle(source);
    return;
  }
  int ok = 1;
  DWORD returned = 0;
  // A sparse source needs a sparse target, or its holes would be filled.
  if (basic.FileAttributes & FILE_ATTRIBUTE_SPARSE_FILE) {
    FILE_SET_SPARSE_BUFFER sparse = {TRUE};
    ok = DeviceIoControl(target, FSCTL_SET_SPARSE, &sparse, sizeof(sparse), NULL, 0, &returned, NULL);
  }
  // Integrity streams must match on both files for ReFS to share their blocks.
  FSCTL_GET_INTEGRITY_INFORMATION_BUFFER integrity;
  if (ok && DeviceIoControl(source, FSCTL_GET_INTEGRITY_INFORMATION, NULL, 0, &integrity, sizeof(integrity),
                            &returned, NULL)) {
    FSCTL_SET_INTEGRITY_INFORMATION_BUFFER set = {integrity.ChecksumAlgorithm, 0, integrity.Flags};
    ok = DeviceIoControl(target, FSCTL_SET_INTEGRITY_INFORMATION, &set, sizeof(set), NULL, 0, &returned, NULL);
  }
  // Extents are duplicated in whole clusters, in pieces smaller than 4 GiB.
  LONGLONG cluster = 64 * 1024;
  if (ok) {
    DWORD sectors, bytes, free_clusters, total;
    wchar_t root[MAX_PATH];
    if (GetVolumePathNameW(job->source, root, MAX_PATH) &&
        GetDiskFreeSpaceW(root, &sectors, &bytes, &free_clusters, &total) && sectors * bytes > 0)
      cluster = (LONGLONG)sectors * bytes;
  }
  const LONGLONG piece = (LONGLONG)1 << 30;
  LONGLONG length = (standard.EndOfFile.QuadPart + cluster - 1) / cluster * cluster;
  if (ok) {
    // ReFS requires the entire aligned range to be within the target's EOF.
    FILE_END_OF_FILE_INFO end;
    end.EndOfFile.QuadPart = length;
    ok = SetFileInformationByHandle(target, FileEndOfFileInfo, &end, sizeof(end));
  }
  for (LONGLONG offset = 0; ok && offset < length; offset += piece) {
    DUPLICATE_EXTENTS_DATA extents;
    extents.FileHandle = source;
    extents.SourceFileOffset.QuadPart = offset;
    extents.TargetFileOffset.QuadPart = offset;
    extents.ByteCount.QuadPart = length - offset < piece ? length - offset : piece;
    ok = DeviceIoControl(target, FSCTL_DUPLICATE_EXTENTS_TO_FILE, &extents, sizeof(extents), NULL, 0, &returned,
                         NULL);
  }
  if (ok) {
    // The rounding to whole clusters may have made the target longer than the source.
    FILE_END_OF_FILE_INFO end;
    end.EndOfFile = standard.EndOfFile;
    ok = SetFileInformationByHandle(target, FileEndOfFileInfo, &end, sizeof(end));
  }
  if (ok) {
    FILE_BASIC_INFO times = basic;
    times.FileAttributes = 0;
    // The clone was changed now, as a copy would be: 0 leaves the time the system gave it.
    times.ChangeTime.QuadPart = 0;
    SetFileInformationByHandle(target, FileBasicInfo, &times, sizeof(times));
    job->cloned = 1;
  } else {
    DWORD error = GetLastError();
    FILE_DISPOSITION_INFO remove = {TRUE};
    SetFileInformationByHandle(target, FileDispositionInfo, &remove, sizeof(remove));
    // What the volume cannot do leads to a copy; anything else is a failure.
    if (error != ERROR_NOT_SUPPORTED && error != ERROR_INVALID_FUNCTION && error != ERROR_NOT_SAME_DEVICE &&
        error != ERROR_INVALID_PARAMETER
#ifdef ERROR_BLOCK_TOO_MANY_REFERENCES
        && error != ERROR_BLOCK_TOO_MANY_REFERENCES
#endif
    )
      fail_windows(job, error);
  }
  CloseHandle(target);
  CloseHandle(source);
}
#else
static void clone_file(CloneJob* job) { (void)job; }
#endif

static void execute(napi_env env, void* data) {
  (void)env;
  clone_file((CloneJob*)data);
}

static void complete(napi_env env, napi_status status, void* data) {
  CloneJob* job = (CloneJob*)data;
  if (status == napi_ok && !job->failure) {
    napi_value result;
    napi_get_boolean(env, job->cloned != 0, &result);
    napi_resolve_deferred(env, job->deferred, result);
  } else {
    napi_value message, code, error;
    const char* name = job->failure ? job->failure : "EIO";
    napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &code);
    napi_create_string_utf8(env, "The file could not be cloned", NAPI_AUTO_LENGTH, &message);
    napi_create_error(env, code, message, &error);
    napi_value errno_value;
    napi_create_int64(env, job->code, &errno_value);
    napi_set_named_property(env, error, "errno", errno_value);
    napi_reject_deferred(env, job->deferred, error);
  }
  napi_delete_async_work(env, job->work);
  free(job->source);
  free(job->target);
  free(job);
}

#if defined(_WIN32)
static wchar_t* path_argument(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf16(env, value, NULL, 0, &length) != napi_ok) return NULL;
  wchar_t* text = (wchar_t*)calloc(length + 1, sizeof(wchar_t));
  if (!text) return NULL;
  napi_get_value_string_utf16(env, value, (char16_t*)text, length + 1, &length);
  return text;
}
#else
static char* path_argument(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) return NULL;
  char* text = (char*)calloc(length + 1, 1);
  if (!text) return NULL;
  napi_get_value_string_utf8(env, value, text, length + 1, &length);
  return text;
}
#endif

static napi_value clone(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value arguments[2];
  napi_get_cb_info(env, info, &count, arguments, NULL, NULL);
  if (count < 2) {
    napi_throw_type_error(env, NULL, "clone(source, target) takes two paths");
    return NULL;
  }
  CloneJob* job = (CloneJob*)calloc(1, sizeof(CloneJob));
  if (!job) {
    napi_throw_error(env, NULL, "Out of memory");
    return NULL;
  }
  job->source = path_argument(env, arguments[0]);
  job->target = path_argument(env, arguments[1]);
  if (!job->source || !job->target) {
    free(job->source);
    free(job->target);
    free(job);
    napi_throw_type_error(env, NULL, "clone(source, target) takes two paths");
    return NULL;
  }
  napi_value promise, name;
  napi_create_promise(env, &job->deferred, &promise);
  napi_create_string_utf8(env, "fileClone", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, NULL, name, execute, complete, job, &job->work);
  napi_queue_async_work(env, job->work);
  return promise;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_value function;
  napi_create_function(env, "clone", NAPI_AUTO_LENGTH, clone, NULL, &function);
  napi_set_named_property(env, exports, "clone", function);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
