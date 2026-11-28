// Loaded only by a synthetic reset child. Never used by production code.
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void cut(void) {
  const char *message = "RESET_NATIVE_UNLINK_CUT\n";
  write(2, message, strlen(message));
  raise(SIGSTOP);
  _exit(99);
}
static int intercepted_unlinkat(int fd, const char *path, int flags) {
  const char *leaf = getenv("SAPILUME_TEST_UNLINK_LEAF");
  const char *when = getenv("SAPILUME_TEST_UNLINK_WHEN");
  int match = leaf && when && strcmp(path, leaf) == 0 && flags == 0;
  if (match && strcmp(when, "BEFORE") == 0) cut();
  if (match && strcmp(when, "ERROR_BEFORE") == 0) {
    errno = EIO;
    return -1;
  }
  int result = unlinkat(fd, path, flags);
  int saved_errno = errno;
  if (match && result == 0 && strcmp(when, "AFTER") == 0) cut();
  errno = saved_errno;
  return result;
}
__attribute__((used)) static struct {
  const void *replacement;
  const void *original;
} pair __attribute__((section("__DATA,__interpose"))) = {
    (const void *)intercepted_unlinkat, (const void *)unlinkat};
