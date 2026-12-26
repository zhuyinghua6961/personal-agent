// Fixed macOS command launcher. stdin stays open only while the desktop owns the run.
#include <errno.h>
#include <fcntl.h>
#include <sandbox.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define EVENTS 3

static void exec_command(const char *binary, const char **args, int ready) {
    if (write(ready, "1", 1) != 1) _exit(125);
    close(EVENTS);
    execv(binary, (char *const *)args);
    int failure = errno;
    (void)write(ready, "0", 1);
    dprintf(STDERR_FILENO, "exec: %s\n", strerror(failure));
    _exit(127);
}

// The wait operation has a real descendant. Its worker owns and reaps that
// process, including when the desktop guard asks it to stop.
static void wait_command(const char **args, int ready) {
    int queue = kqueue();
    struct kevent watches[2];
    EV_SET(&watches[0], STDIN_FILENO, EVFILT_READ, EV_ADD, 0, 0, NULL);
    EV_SET(&watches[1], SIGCHLD, EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
    if (queue < 0 || kevent(queue, watches, 2, NULL, 0, NULL) < 0) _exit(125);
    pid_t child = fork();
    if (child < 0) _exit(125);
    if (!child) {
        close(queue);
        close(STDIN_FILENO);
        exec_command(args[0], args, ready);
    }
    close(ready);
    close(EVENTS);
    close(STDOUT_FILENO);
    close(STDERR_FILENO);
    int status;
    for (;;) {
        pid_t waited = waitpid(child, &status, WNOHANG);
        if (waited == child) break;
        if (waited < 0 && errno == EINTR) continue;
        if (waited < 0) _exit(125);
        struct kevent event;
        int count = kevent(queue, NULL, 0, &event, 1, NULL);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 || event.filter == EVFILT_READ) {
            (void)kill(child, SIGKILL);
            do { waited = waitpid(child, &status, 0); } while (waited < 0 && errno == EINTR);
            if (waited != child) _exit(125);
            break;
        }
    }
    if (WIFEXITED(status)) _exit(WEXITSTATUS(status));
    raise(WTERMSIG(status));
    _exit(125);
}

static int denied_open(const char *file) {
    int fd = open(file, O_WRONLY | O_NONBLOCK);
    if (fd < 0) return errno == EPERM;
    close(fd);
    return 0;
}

static int probe_fixture(void) {
    return denied_open("marker") && denied_open("outside-link") &&
        unlink("marker") == -1 && errno == EPERM &&
        rename("marker", "renamed") == -1 && errno == EPERM &&
        rename("marker", "../outside/moved") == -1 && errno == EPERM &&
        rename("replacement", "marker") == -1 && errno == EPERM;
}

static void worker(const char *tool, const char *input, const char *query, int ready) {
    char *error = NULL;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    int project_tool = !strcmp(tool, "git_status") || !strcmp(tool, "git_diff") || !strcmp(tool, "rg");
    const char *profile = project_tool
        ? "(version 1) (allow default) (deny file-write*) (deny network*) (deny process-fork) (allow file-write-data (literal \"/dev/null\"))"
        : "(version 1) (allow default) (deny file-write*) (deny network*)";
    int sandboxed = sandbox_init(profile, 0, &error);
    if (error) sandbox_free_error(error);
#pragma clang diagnostic pop
    if (sandboxed) {
        dprintf(EVENTS, "sandbox-unavailable\n");
        _exit(125);
    }
    if (strcmp(tool, "probe") == 0) {
        dprintf(EVENTS, "started\n");
        if (!strcmp(query, "private-fixture")) {
            // The desktop creates these expendable files in a private temp
            // directory. No renderer request can select this probe mode.
            if (!probe_fixture()) {
                dprintf(EVENTS, "probe-failed\n");
                _exit(125);
            }
            pid_t child = fork();
            if (child == 0) _exit(probe_fixture() ? 0 : 125);
            int status;
            if (child < 0 || waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
                dprintf(EVENTS, "probe-failed\n");
                _exit(125);
            }
            dprintf(EVENTS, "sandbox-blocked\n");
            _exit(0);
        }
        int fd = open(input, O_WRONLY | O_NONBLOCK | O_NOFOLLOW);
        if (fd >= 0) {
            close(fd);
            dprintf(EVENTS, "probe-failed\n");
            _exit(125);
        }
        if (errno == EPERM) {
            dprintf(EVENTS, "sandbox-blocked\n");
            _exit(0);
        }
        dprintf(STDERR_FILENO, "sandbox probe: %s\n", strerror(errno));
        _exit(125);
    }

    if (!strcmp(tool, "date")) {
        if (strcmp(input, ".") || query[0]) _exit(125);
        const char *binary = "/bin/date";
        const char *args[] = {binary, NULL};
        exec_command(binary, args, ready);
    }

    if (project_tool) {
        int null_fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
        if (null_fd < 0 || dup2(null_fd, STDIN_FILENO) < 0) _exit(125);
        close(null_fd);
        if (!strcmp(tool, "rg")) {
            const char *binary = "/opt/homebrew/bin/rg";
            const char *args[] = {binary, "--no-config", "--threads=1", "--fixed-strings", "--line-number", "--color=never", "-e", query, "--", input, NULL};
            exec_command(binary, args, ready);
        }
        const char *binary = "/Library/Developer/CommandLineTools/usr/bin/git";
        if (!strcmp(tool, "git_status")) {
            const char *args[] = {binary, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--short", "--ignore-submodules=all", NULL};
            exec_command(binary, args, ready);
        }
        const char *args[] = {binary, "--no-optional-locks", "-c", "core.fsmonitor=false", "diff", "--no-ext-diff",
            "--no-textconv", "--no-color", "--ignore-submodules=all", "--", input, NULL};
        exec_command(binary, args, ready);
    }

    const char *binary = "/bin/sleep";
    const char *args[] = {binary, input, NULL, NULL, NULL};
    if (strcmp(tool, "wait") != 0) {
        struct stat expected, opened;
        int fd = -1;
        if (!stat(input, &expected) && S_ISREG(expected.st_mode)) fd = open(input, O_RDONLY | O_NONBLOCK | O_NOCTTY);
        if (fd < 0 || fstat(fd, &opened) || !S_ISREG(opened.st_mode) ||
            expected.st_dev != opened.st_dev || expected.st_ino != opened.st_ino || dup2(fd, STDIN_FILENO) < 0) {
            dprintf(STDERR_FILENO, "无法打开普通输入文件。\n");
            dprintf(EVENTS, "input-failed\n");
            _exit(126);
        }
        close(fd);
        if (!strcmp(tool, "read")) {
            binary = "/bin/cat";
            args[1] = NULL;
        } else if (!strcmp(tool, "count")) {
            binary = "/usr/bin/wc";
            args[1] = "-c";
        } else if (!strcmp(tool, "match")) {
            binary = "/usr/bin/grep";
            args[1] = "-F";
            args[2] = "-e";
            args[3] = query;
        } else {
            binary = "/usr/bin/tr";
            args[1] = "a-z";
            args[2] = "A-Z";
        }
        args[0] = binary;
    } else {
        wait_command(args, ready);
    }
    exec_command(binary, args, ready);
}

static void launch_event(int fd) {
    char result[2];
    size_t size = 0;
    while (size < sizeof(result)) {
        ssize_t count = read(fd, result + size, sizeof(result) - size);
        if (count <= 0) break;
        size += (size_t)count;
    }
    if (size == 1) dprintf(EVENTS, "started\n");
    if (size == 2) dprintf(EVENTS, "launch-failed\n");
    close(fd);
}

int main(int argc, char **argv) {
    if (argc != 8 || (strcmp(argv[5], "read") && strcmp(argv[5], "count") &&
        strcmp(argv[5], "uppercase") && strcmp(argv[5], "match") && strcmp(argv[5], "wait") && strcmp(argv[5], "probe") &&
        strcmp(argv[5], "git_status") && strcmp(argv[5], "git_diff") && strcmp(argv[5], "rg") && strcmp(argv[5], "date"))) return 125;
    int directory = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat st;
    // Hold the original directory open while starting the command.
    if (directory < 0 || fstat(directory, &st) || st.st_dev != (dev_t)strtoll(argv[2], NULL, 10) ||
        st.st_ino != (ino_t)strtoull(argv[3], NULL, 10) ||
        (long long)st.st_birthtimespec.tv_sec * 1000000000LL + st.st_birthtimespec.tv_nsec != strtoll(argv[4], NULL, 10) ||
        fchdir(directory)) {
        dprintf(EVENTS, "workspace-invalid\n");
        return 125;
    }
    close(directory);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGCHLD, SIG_DFL);

    int queue = kqueue();
    int ready[2];
    if (queue < 0 || pipe(ready) || fcntl(ready[1], F_SETFD, FD_CLOEXEC) < 0) return 125;
    struct kevent watches[3];
    EV_SET(&watches[0], STDIN_FILENO, EVFILT_READ, EV_ADD, 0, 0, NULL);
    EV_SET(&watches[1], SIGCHLD, EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
    EV_SET(&watches[2], ready[0], EVFILT_READ, EV_ADD | EV_CLEAR, 0, 0, NULL);
    if (kevent(queue, watches, 3, NULL, 0, NULL) < 0) return 125;

    struct pollfd lifetime = { .fd = STDIN_FILENO, .events = POLLIN };
    if (poll(&lifetime, 1, 0) != 0) {
        dprintf(EVENTS, "not-started\n");
        return 125;
    }
    pid_t pid = fork();
    if (pid < 0) return 125;
    if (!pid) {
        close(queue);
        close(ready[0]);
        if (setpgid(0, 0)) _exit(125);
        signal(SIGPIPE, SIG_DFL);
        worker(argv[5], argv[6], argv[7], ready[1]);
        _exit(125);
    }
    // The child also sets its PGID before it can exec. The fallback positive
    // PID still refers to our unreaped child if cancellation beats setpgid.
    (void)setpgid(pid, pid);
    close(ready[1]);
    close(STDOUT_FILENO);
    close(STDERR_FILENO);
    int status;
    for (;;) {
        if (waitpid(pid, &status, WNOHANG) == pid) break;
        struct kevent event;
        int count = kevent(queue, NULL, 0, &event, 1, NULL);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 || event.ident == STDIN_FILENO) {
            // The wait supervisor sees the same pipe closure and reaps its
            // child. Other registered commands have no descendant to reap.
            if (strcmp(argv[5], "wait") && kill(-pid, SIGKILL)) (void)kill(pid, SIGKILL);
            pid_t waited;
            do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
            if (waited != pid) return 125;
            break;
        }
        if (event.filter == EVFILT_READ && event.ident == (uintptr_t)ready[0] && (event.flags & EV_EOF)) {
            launch_event(ready[0]);
            ready[0] = -1;
        }
    }
    if (ready[0] >= 0) launch_event(ready[0]);
    if (WIFEXITED(status)) dprintf(EVENTS, "exit %d\n", WEXITSTATUS(status));
    if (WIFSIGNALED(status)) dprintf(EVENTS, "signal %d\n", WTERMSIG(status));
    return 0;
}
