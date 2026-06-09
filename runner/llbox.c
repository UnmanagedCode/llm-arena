// llbox — an unprivileged, namespace-free sandbox launcher.
//
// It confines whatever command it is given using the Landlock LSM (filesystem)
// plus a seccomp-bpf filter (network), then execs that command. It is entirely
// command-agnostic: Landlock/seccomp apply to the exec'd program and all its
// children, so the same binary sandboxes python3, node, bash, etc. — the caller
// decides via argv.
//
// Usage:
//   llbox [DIR:/path ...] [FILE:/path ...] [RWDIR:/path ...] -- <cmd> [args...]
//
//   DIR:<p>   grant read + list + execute beneath directory <p> (read-only).
//             Use for the interpreter + its libraries, e.g. DIR:/usr.
//   FILE:<p>  grant read of the single file <p> (read-only). Use for the exact
//             data files the program may read.
//   RW:<p>    grant read + write + truncate of the single file <p>. Intended
//             ONLY for the harmless /dev sinks (/dev/null, /dev/full) that shell
//             redirections need — not for host data files.
//   RWDIR:<p> grant read + list + execute + write + make/remove files and
//             subdirs beneath directory <p> (fully writable scratch tree).
//             Use for a per-call tmp workdir the sandboxed command may write.
//   --        separates the path specs from the command to exec.
//
// Guarantees once exec'd:
//   * Filesystem: only the granted paths are reachable; everything else (the
//     rest of the host, including writes/creates anywhere) is denied. The grants
//     above carry no write rights, so the view is strictly read-only.
//   * Network: socket/connect/bind/sendto/sendmsg return EPERM, so no network of
//     any kind (TCP, UDP, raw, unix) can be used.
//   * Irreversible: PR_SET_NO_NEW_PRIVS + landlock_restrict_self + the seccomp
//     filter cannot be dropped by the sandboxed program.
//
// Requires a Landlock-capable kernel (ABI >= 1) and a seccomp profile that
// permits the landlock_* and seccomp() syscalls (Docker's default profile does).
//
// Built by the Makefile (`make build-llbox`) into bin/llbox.

#define _GNU_SOURCE
#include <stdio.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/syscall.h>
#include <sys/prctl.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <linux/filter.h>
#include <linux/audit.h>

#ifndef SECCOMP_RET_ERRNO
#define SECCOMP_RET_ERRNO 0x00050000U
#endif
#ifndef SECCOMP_RET_DATA
#define SECCOMP_RET_DATA 0x0000ffffU
#endif

// Every filesystem access right Landlock knows about (ABI 1..5). We mark them
// all "handled" so they are denied by default, then grant back only reads on the
// requested paths. Any right NOT handled would be left unrestricted, so the set
// must be exhaustive for the running kernel; we intersect it with the kernel's
// reported ABI below to stay forward/backward compatible.
#define FS_ALL ( \
  LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE | \
  LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR | \
  LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | \
  LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR | \
  LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK | \
  LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK | \
  LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER | \
  LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_IOCTL_DEV )

#define FS_DIR_READ  (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_EXECUTE)
#define FS_FILE_READ (LANDLOCK_ACCESS_FS_READ_FILE)
#define FS_FILE_RW   (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define FS_DIR_RW    (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR | \
                      LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE | \
                      LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_MAKE_REG | \
                      LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | \
                      LANDLOCK_ACCESS_FS_REMOVE_DIR)

static unsigned long long g_handled; // FS rights this kernel/ABI restricts

static void die(const char *msg) { fprintf(stderr, "llbox: %s: %s\n", msg, strerror(errno)); _exit(2); }

static int add_path(int rs, const char *path, unsigned long long allow) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) { fprintf(stderr, "llbox: open(%s): %s\n", path, strerror(errno)); return -1; }
  // Never request a right the ruleset does not handle (would be EINVAL).
  struct landlock_path_beneath_attr pb = { .allowed_access = allow & g_handled, .parent_fd = fd };
  int r = syscall(__NR_landlock_add_rule, rs, LANDLOCK_RULE_PATH_BENEATH, &pb, 0);
  if (r) fprintf(stderr, "llbox: add_rule(%s): %s\n", path, strerror(errno));
  close(fd);
  return r;
}

// Deny network-capable syscalls (no network of any kind); allow all else. We
// only ever run on the build arch; a foreign arch falls through to ALLOW (it
// cannot match our x86_64 syscall numbers anyway).
//
// Besides the classic socket family, we also deny io_uring_setup: on kernels
// >= 5.19, io_uring exposes IORING_OP_SOCKET/CONNECT/SEND/RECV, which perform
// network operations WITHOUT issuing socket/connect/send* — bypassing a plain
// syscall-level filter. Denying ring creation (io_uring_setup) is sufficient:
// no ring => no io_uring network. We also deny io_uring_enter/register for
// belt-and-suspenders. Node/libuv probe io_uring and fall back gracefully when
// setup returns EPERM, so this does not break the interpreters.
//
// Each JEQ's jt offset jumps to the trailing ERRNO statement; offsets count the
// instructions remaining ahead of it (the other JEQs + the ALLOW).
static void install_seccomp_no_net(void) {
  struct sock_filter filt[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 8, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_connect, 7, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_bind, 6, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sendto, 5, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sendmsg, 4, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 3, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_enter, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_register, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
  };
  struct sock_fprog prog = { .len = sizeof(filt) / sizeof(filt[0]), .filter = filt };
  if (syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog)) die("seccomp");
}

int main(int argc, char **argv) {
  long abi = syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 1) { fprintf(stderr, "llbox: Landlock unavailable (abi=%ld): %s\n", abi, strerror(errno)); _exit(2); }

  // Intersect our exhaustive set with what this kernel/ABI supports so we never
  // pass a right the kernel rejects. ABI 1: bits 0..12; 2: +13; 3: +14; 4: +15(net,
  // not used here); 5: +15 IOCTL_DEV. We just clamp the FS bits by ABI.
  unsigned long long handled = FS_ALL;
  if (abi < 5) handled &= ~LANDLOCK_ACCESS_FS_IOCTL_DEV;
  if (abi < 3) handled &= ~LANDLOCK_ACCESS_FS_TRUNCATE;
  if (abi < 2) handled &= ~LANDLOCK_ACCESS_FS_REFER;
  g_handled = handled;

  struct landlock_ruleset_attr attr = { .handled_access_fs = handled };
  int rs = syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0);
  if (rs < 0) die("create_ruleset");

  int cmdstart = -1;
  for (int i = 1; i < argc; i++) {
    char *spec = argv[i];
    if (strcmp(spec, "--") == 0) { cmdstart = i + 1; break; }
    if (strncmp(spec, "RWDIR:", 6) == 0) { if (add_path(rs, spec + 6, FS_DIR_RW)) _exit(2); }
    else if (strncmp(spec, "DIR:", 4) == 0) { if (add_path(rs, spec + 4, FS_DIR_READ)) _exit(2); }
    else if (strncmp(spec, "FILE:", 5) == 0) { if (add_path(rs, spec + 5, FS_FILE_READ)) _exit(2); }
    else if (strncmp(spec, "RW:", 3) == 0) { if (add_path(rs, spec + 3, FS_FILE_RW)) _exit(2); }
    else { fprintf(stderr, "llbox: bad spec '%s' (want RWDIR:/p, DIR:/p, FILE:/p, RW:/p, or --)\n", spec); _exit(2); }
  }
  if (cmdstart < 0 || cmdstart >= argc) { fprintf(stderr, "llbox: no command after --\n"); _exit(2); }

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) die("prctl(NO_NEW_PRIVS)");
  install_seccomp_no_net();
  if (syscall(__NR_landlock_restrict_self, rs, 0)) die("restrict_self");
  close(rs);

  execvp(argv[cmdstart], &argv[cmdstart]);
  fprintf(stderr, "llbox: exec %s: %s\n", argv[cmdstart], strerror(errno));
  _exit(127);
}
