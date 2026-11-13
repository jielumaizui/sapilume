// macOS checkpoint child. SQLite comes from the installed better-sqlite3 build.
// The Core supervisor owns admission, timeout, termination and close settlement.
#if !defined(__APPLE__)
#error This checkpoint entrypoint is only built for macOS.
#endif
#include "sqlite3.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int channel = -1;
static uint64_t decimal(const char *s) {
  if (!s || !*s || (s[0]=='0' && s[1])) exit(64);
  uint64_t n=0;
  for (const char *p=s; *p; p++) {
    if (*p<'0'||*p>'9'||n>(UINT64_MAX-(unsigned)(*p-'0'))/10) exit(64);
    n=n*10+(unsigned)(*p-'0');
  }
  return n;
}
static int64_t monotonic_ms(void) {
  struct timespec t;
  if(clock_gettime(CLOCK_MONOTONIC,&t)) exit(70);
  return (int64_t)t.tv_sec*1000+t.tv_nsec/1000000;
}
static bool ready(short events,int64_t deadline) {
  for (;;) {
    int64_t left=deadline-monotonic_ms(); if(left<=0) return false;
    struct pollfd p={channel,events,0};
    int n=poll(&p,1,left>INT_MAX?INT_MAX:(int)left);
    if(n<0&&errno==EINTR) continue;
    return n>0&&(p.revents&events)!=0&&(p.revents&(POLLERR|POLLNVAL))==0;
  }
}
static bool frame(const char *s) {
  size_t n=strlen(s),at=0; int64_t deadline=monotonic_ms()+5000;
  while(at<n) {
    if(!ready(POLLOUT,deadline))return false;
    ssize_t done=write(channel,s+at,n-at);
    if(done<0&&(errno==EINTR||errno==EAGAIN))continue;
    if(done<=0)return false;
    at+=(size_t)done;
  }
  return true;
}
static bool start(void) {
  const char expected[]="{\"schema\":\"SQLITE_CHILD_CONTROL_V1\",\"owner\":\"CHECKPOINT\",\"type\":\"START\"}\n";
  char input[sizeof(expected)];size_t at=0;int64_t deadline=monotonic_ms()+5000;
  while(at<sizeof(input)-1) {
    if(!ready(POLLIN,deadline))return false;
    ssize_t n=read(channel,input+at,1);
    if(n<0&&(errno==EINTR||errno==EAGAIN))continue;
    if(n!=1)return false;
    if(input[at++]=='\n')break;
  }
  input[at]=0;return strcmp(input,expected)==0;
}
static void *watch_parent(void *unused) {
  (void)unused;
  for (;;) {
    struct pollfd p={channel,POLLIN,0}; int n=poll(&p,1,-1);
    if(n<0&&errno==EINTR)continue;
    if(n>0&&(p.revents&(POLLIN|POLLHUP|POLLERR|POLLNVAL))) {
      char c;ssize_t bytes=read(channel,&c,1);
      if(bytes>0)_exit(64); // There is exactly one permitted START frame.
      if(bytes<0&&(errno==EAGAIN||errno==EINTR))continue;
    }
    // Allow SQLite close to finish naturally, then bound an orphaned native call.
    int64_t deadline=monotonic_ms()+5000;
    while(monotonic_ms()<deadline){struct timespec t={0,100000000};nanosleep(&t,NULL);}
    _exit(70);
  }
}
static bool identity(const char *path,uint64_t dev,uint64_t ino) {
  char *canonical=realpath(path,NULL);if(!canonical)return false;
  struct stat s;bool ok=lstat(canonical,&s)==0&&S_ISREG(s.st_mode)&&(uint64_t)s.st_dev==dev&&(uint64_t)s.st_ino==ino;
  free(canonical);return ok;
}
static bool scalar(sqlite3 *db,const char *sql,const char *expected) {
  sqlite3_stmt *s=NULL;bool ok=false;
  if(sqlite3_prepare_v2(db,sql,-1,&s,NULL)==SQLITE_OK&&sqlite3_step(s)==SQLITE_ROW) {
    const unsigned char *v=sqlite3_column_text(s,0);ok=v&&strcmp((const char*)v,expected)==0;
  }
  if(sqlite3_finalize(s)!=SQLITE_OK)ok=false;
  return ok;
}
int main(int argc,char **argv) {
  if(argc==2 && strcmp(argv[1],"--build-identity")==0) {
    puts(sqlite3_sourceid());
    for(int i=0;sqlite3_compileoption_get(i)!=NULL;i++) puts(sqlite3_compileoption_get(i));
    return ferror(stdout)?70:0;
  }
  if(argc!=6)return 64;
  uint64_t dev=decimal(argv[2]),ino=decimal(argv[3]),timeout=decimal(argv[4]);
  if(timeout>INT_MAX||(strcmp(argv[5],"PASSIVE")&&strcmp(argv[5],"TRUNCATE")))return 64;
  uint64_t descriptor=decimal(getenv("NODE_CHANNEL_FD"));
  if(descriptor<3||descriptor>1024)return 64;
  channel=(int)descriptor;
  signal(SIGPIPE,SIG_IGN);
  int flags=fcntl(channel,F_GETFL);if(flags<0||fcntl(channel,F_SETFL,flags|O_NONBLOCK))return 70;
  if(!frame("{\"schema\":\"SQLITE_CHILD_CONTROL_V1\",\"owner\":\"CHECKPOINT\",\"type\":\"READY\"}\n")||!start())return 70;
  pthread_t watcher;if(pthread_create(&watcher,NULL,watch_parent,NULL))return 70;
  pthread_detach(watcher);
  if(!identity(argv[1],dev,ino))return 65;
  char *path=realpath(argv[1],NULL);if(!path)return 65;
  sqlite3 *db=NULL;
  int rc=sqlite3_open_v2(path,&db,SQLITE_OPEN_READWRITE|SQLITE_OPEN_FULLMUTEX,NULL);free(path);
  bool ok=rc==SQLITE_OK;
  if(ok)ok=sqlite3_busy_timeout(db,(int)timeout)==SQLITE_OK&&identity(argv[1],dev,ino);
  if(ok)ok=scalar(db,"PRAGMA journal_mode","wal")&&sqlite3_exec(db,"PRAGMA synchronous=FULL",NULL,NULL,NULL)==SQLITE_OK&&scalar(db,"PRAGMA synchronous","2");
  int log=-1,checkpointed=-1,busy=0;
  if(ok){rc=sqlite3_wal_checkpoint_v2(db,NULL,strcmp(argv[5],"PASSIVE")==0?SQLITE_CHECKPOINT_PASSIVE:SQLITE_CHECKPOINT_TRUNCATE,&log,&checkpointed);busy=rc==SQLITE_BUSY;ok=rc==SQLITE_OK||busy;}
  if(ok)ok=identity(argv[1],dev,ino);
  if(db&&sqlite3_close(db)!=SQLITE_OK)ok=false;
  if(!ok)return 66;
  char result[256];int count=snprintf(result,sizeof(result),"{\"type\":\"complete\",\"busy\":%d,\"log\":%d,\"checkpointed\":%d,\"journalMode\":\"wal\",\"synchronous\":2}\n",busy,log,checkpointed);
  if(count<0||(size_t)count>=sizeof(result)||!frame(result))return 70;
  return 0;
}
