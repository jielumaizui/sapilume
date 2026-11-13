#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

// Test child only: replace the real published leaf after the real linkat succeeds.
// Production code, its openat call, and its fstat rejection are not substituted.
static int publish_then_replace(int old_directory, const char* old_path,
                                int new_directory, const char* new_path, int flags) {
  const int result = linkat(old_directory, old_path, new_directory, new_path, flags);
  if (result == 0 && std::strcmp(new_path, ".published-race") == 0) {
    if (unlinkat(new_directory, new_path, 0) != 0 || mkfifoat(new_directory, new_path, 0600) != 0)
      _exit(93);
    constexpr char marker[] = "PUBLISHED_FIFO_INSTALLED\n";
    if (write(STDERR_FILENO, marker, sizeof(marker) - 1) != sizeof(marker) - 1)
      _exit(94);
  }
  return result;
}

__attribute__((used, section("__DATA,__interpose")))
static const struct { const void* replacement; const void* original; } interposition = {
    reinterpret_cast<const void*>(&publish_then_replace), reinterpret_cast<const void*>(&linkat)};
