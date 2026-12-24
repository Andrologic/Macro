/* Loaded with LD_PRELOAD by the tests that call a synthetic MCP service, never
 * built into the server or into the package. The server only accepts public
 * addresses: `mcp.example.test` resolves to one here, and any connection to this
 * address goes to the loopback instead. Nothing leaves the machine. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <netdb.h>
#include <netinet/in.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#define PUBLIC "8.8.4.4"

int getaddrinfo(const char *restrict node, const char *restrict service,
                const struct addrinfo *restrict hints, struct addrinfo **restrict found) {
    static int (*real)(const char *, const char *, const struct addrinfo *, struct addrinfo **);
    if (!real) *(void **)&real = dlsym(RTLD_NEXT, "getaddrinfo");
    if (node && strcmp(node, "mcp.example.test") == 0) node = PUBLIC;
    return real(node, service, hints, found);
}

int connect(int socket, const struct sockaddr *address, socklen_t length) {
    struct sockaddr_in target;
    if (address->sa_family == AF_INET && length >= sizeof target) {
        memcpy(&target, address, sizeof target);
        if (target.sin_addr.s_addr == inet_addr(PUBLIC)) {
            target.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            address = (const struct sockaddr *)&target;
            length = sizeof target;
        }
    }
    return (int)syscall(SYS_connect, socket, address, length);
}
