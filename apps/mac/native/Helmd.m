// Which programs listen on helmd's port (src/helmd.blood).
#import "Helm.h"
#import <arpa/inet.h>
#import <libproc.h>
#import <unistd.h>

/// Whether this socket takes what is sent to 127.0.0.1:`port`.
static BOOL takes(const struct socket_fdinfo *socket, int64_t port) {
    if (socket->psi.soi_kind != SOCKINFO_TCP || socket->psi.soi_proto.pri_tcp.tcpsi_state != TSI_S_LISTEN) return NO;
    const struct in_sockinfo *at = &socket->psi.soi_proto.pri_tcp.tcpsi_ini;
    if (ntohs((uint16_t)at->insi_lport) != port) return NO;
    if (at->insi_vflag & INI_IPV4) {
        in_addr_t address = at->insi_laddr.ina_46.i46a_addr4.s_addr;
        if (address == htonl(INADDR_ANY) || address == htonl(INADDR_LOOPBACK)) return YES;
    }
    // One for every address of IPv6 takes IPv4 as well.
    return at->insi_vflag & INI_IPV6 && IN6_IS_ADDR_UNSPECIFIED(&at->insi_laddr.ina_6);
}

/// One line each: `<pid> <yes when this app started it, or no> <its program>`. Only this person's programs can be seen.
int64_t helm_helmd_listeners(int64_t port, uint8_t *out, size_t room) { @autoreleasepool {
    NSMutableString *lines = [NSMutableString new];
    int bytes = proc_listpids(PROC_UID_ONLY, geteuid(), NULL, 0);
    // Some may start meanwhile.
    NSMutableData *pids = [NSMutableData dataWithLength:(NSUInteger)MAX(bytes, 0) + 64 * sizeof(pid_t)];
    bytes = proc_listpids(PROC_UID_ONLY, geteuid(), pids.mutableBytes, (int)pids.length);
    for (int i = 0; i < bytes / (int)sizeof(pid_t); i++) {
        pid_t pid = ((pid_t *)pids.mutableBytes)[i];
        int size = pid > 0 ? proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0) : 0;
        if (size <= 0) continue;
        NSMutableData *files = [NSMutableData dataWithLength:(NSUInteger)size];
        size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, files.mutableBytes, size);
        const struct proc_fdinfo *file = files.bytes;
        for (int k = 0; k < size / (int)sizeof *file; k++) {
            struct socket_fdinfo socket;
            if (file[k].proc_fdtype != PROX_FDTYPE_SOCKET || proc_pidfdinfo(pid, file[k].proc_fd, PROC_PIDFDSOCKETINFO, &socket, sizeof socket) != sizeof socket) continue;
            if (!takes(&socket, port)) continue;
            struct proc_bsdshortinfo about = {0};
            proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &about, sizeof about);
            char program[PROC_PIDPATHINFO_MAXSIZE] = "";
            // There is no path any more when an update deleted the file.
            if (proc_pidpath(pid, program, sizeof program) <= 0) strlcpy(program, about.pbsi_comm, sizeof program);
            [lines appendFormat:@"%d %@ %@\n", pid, (pid_t)about.pbsi_ppid == getpid() ? @"yes" : @"no", @(program) ?: @""];
            break;
        }
    }
    return HelmGive(lines, out, room);
}}
