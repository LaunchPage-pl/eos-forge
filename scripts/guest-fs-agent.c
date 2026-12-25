/*
 * eos-forge guest filesystem agent (x86_64 Linux, static binary).
 *
 * Listens on /dev/ttyS0 in raw mode, parses binary FORG frames and answers
 * only to valid requests. Uses openat/O_NOFOLLOW relative to "/" so symlinks
 * cannot escape the guest root. No auto-typing: nothing is written to the
 * serial port unless a complete valid request frame arrived.
 *
 * Frame format (big-endian):
 *   [MAGIC:4 "FORG"] [VERSION:2 = 1] [SEQ:4] [LENGTH:4] [CRC32:4] [PAYLOAD:LENGTH]
 * CRC32 is IEEE (reflected 0xedb88320, init 0xffffffff, final xor 0xffffffff)
 * over header bytes 0..13 plus payload.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <termios.h>
#include <unistd.h>

#define FRAME_VERSION 1
#define MAX_FRAME_LEN (1024u * 1024u)
#define MAX_PATH_LEN 4096u
#define MAX_FILE_SIZE (1024u * 1024u)
#define MAX_ENTRIES 500
#define SERIAL_DEV "/dev/ttyS0"

static uint32_t crc_table[256];

static void crc32_init(void) {
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t c = i;
        for (int b = 0; b < 8; b++) {
            c = (c & 1) ? ((c >> 1) ^ 0xedb88320u) : (c >> 1);
        }
        crc_table[i] = c;
    }
}

static void put_be16(unsigned char *p, uint16_t v) {
    p[0] = (unsigned char)((v >> 8) & 0xff);
    p[1] = (unsigned char)(v & 0xff);
}
static void put_be32(unsigned char *p, uint32_t v) {
    p[0] = (unsigned char)((v >> 24) & 0xff);
    p[1] = (unsigned char)((v >> 16) & 0xff);
    p[2] = (unsigned char)((v >> 8) & 0xff);
    p[3] = (unsigned char)(v & 0xff);
}
static uint16_t get_be16(const unsigned char *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | p[1]);
}
static uint32_t get_be32(const unsigned char *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

static int write_all(int fd, const unsigned char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

/* Growable string builder for JSON responses. */
typedef struct {
    char *data;
    size_t len;
    size_t cap;
} StrBuf;

static int sb_reserve(StrBuf *sb, size_t extra) {
    if (sb->len + extra + 1 <= sb->cap) return 0;
    size_t cap = sb->cap ? sb->cap : 256;
    while (cap < sb->len + extra + 1) {
        if (cap > MAX_FRAME_LEN) return -1;
        cap *= 2;
    }
    char *p = (char *)realloc(sb->data, cap);
    if (!p) return -1;
    sb->data = p;
    sb->cap = cap;
    return 0;
}

static int sb_append(StrBuf *sb, const char *s, size_t n) {
    if (sb_reserve(sb, n) != 0) return -1;
    memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
    return 0;
}

static int sb_append_str(StrBuf *sb, const char *s) {
    return sb_append(sb, s, strlen(s));
}

static int sb_append_uint(StrBuf *sb, uint32_t v) {
    char tmp[24];
    int n = snprintf(tmp, sizeof(tmp), "%u", v);
    if (n < 0) return -1;
    return sb_append(sb, tmp, (size_t)n);
}

static int sb_append_json_string(StrBuf *sb, const char *s) {
    static const char hex[] = "0123456789abcdef";
    if (sb_append_str(sb, "\"") != 0) return -1;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        unsigned char c = *p;
        if (c == '"' || c == '\\') {
            char esc[2] = { '\\', (char)c };
            if (sb_append(sb, esc, 2) != 0) return -1;
        } else if (c < 0x20) {
            char esc[6] = { '\\', 'u', '0', '0', hex[(c >> 4) & 0xf], hex[c & 0xf] };
            if (sb_append(sb, esc, 6) != 0) return -1;
        } else {
            if (sb_append(sb, (const char *)&c, 1) != 0) return -1;
        }
    }
    return sb_append_str(sb, "\"");
}

static int send_frame(int fd, uint32_t seq, const char *payload, size_t plen) {
    if (plen > MAX_FRAME_LEN) return -1;
    unsigned char *frame = (unsigned char *)malloc(18 + plen);
    if (!frame) return -1;
    frame[0] = 'F'; frame[1] = 'O'; frame[2] = 'R'; frame[3] = 'G';
    put_be16(frame + 4, FRAME_VERSION);
    put_be32(frame + 6, seq);
    put_be32(frame + 10, (uint32_t)plen);
    memcpy(frame + 18, payload, plen);
    /* CRC over header bytes 0..13 plus payload. */
    uint32_t crc = 0xffffffffu;
    for (int i = 0; i < 14; i++) crc = (crc >> 8) ^ crc_table[(crc ^ frame[i]) & 0xffu];
    for (size_t i = 0; i < plen; i++) crc = (crc >> 8) ^ crc_table[(crc ^ frame[18 + i]) & 0xffu];
    crc ^= 0xffffffffu;
    put_be32(frame + 14, crc);
    int rc = write_all(fd, frame, 18 + plen);
    free(frame);
    return rc;
}

/* Minimal JSON string value extractor: {"key":"value", ...} */
static int json_get_string(const char *json, const char *key, char *out, size_t out_sz) {
    size_t klen = strlen(key);
    const char *p = json;
    while ((p = strstr(p, "\"")) != NULL) {
        const char *q = p + 1;
        if (strncmp(q, key, klen) == 0 && q[klen] == '"') {
            q += klen + 1;
            while (*q == ' ' || *q == '\t' || *q == ':') q++;
            if (*q != '"') return -1;
            q++;
            size_t n = 0;
            while (*q && *q != '"') {
                unsigned char c = (unsigned char)*q++;
                if (c == '\\' && *q) {
                    c = (unsigned char)*q++;
                    if (c == 'n') c = '\n';
                    else if (c == 'r') c = '\r';
                    else if (c == 't') c = '\t';
                }
                if (c == '\0') return -1;
                if (n + 1 >= out_sz) return -1;
                out[n++] = (char)c;
            }
            if (*q != '"') return -1;
            out[n] = '\0';
            return 0;
        }
        p = q;
    }
    return -1;
}

static int errno_to_error(int e) {
    if (e == EACCES || e == EPERM) return EACCES;
    if (e == ELOOP || e == ENOTDIR) return ELOOP;
    return ENOENT;
}

/* Validate path per ABI: empty invalid, "/" is root, absolute paths allowed,
 * reject "..", NUL and newline, max 4096 bytes. */
static int validate_path(const char *path, char *out, size_t out_sz) {
    if (!path || path[0] == '\0') return -1;
    size_t len = strlen(path);
    if (len > MAX_PATH_LEN) return -1;
    if (strstr(path, "..") != NULL || strchr(path, '\n') != NULL) return -1;
    const char *p = path;
    while (*p == '/') p++;
    if (*p == '\0') {
        if (out_sz < 2) return -1;
        out[0] = '/'; out[1] = '\0';
        return 0;
    }
    if (strlen(p) >= out_sz) return -1;
    strcpy(out, p);
    return 0;
}

/* Resolve a normalized path (relative to root_fd, or "/" for root) using
 * openat per component with O_NOFOLLOW to prevent symlink escape. */
static int resolve_path(int root_fd, const char *rel, int final_flags) {
    if (rel[0] == '/' && rel[1] == '\0') return dup(root_fd);
    int cur = dup(root_fd);
    if (cur < 0) return -1;
    const char *p = rel;
    while (*p) {
        while (*p == '/') p++;
        if (!*p) break;
        const char *start = p;
        while (*p && *p != '/') p++;
        size_t clen = (size_t)(p - start);
        if (clen > 255 || clen == 0) { close(cur); errno = ENOENT; return -1; }
        char comp[256];
        memcpy(comp, start, clen);
        comp[clen] = '\0';
        int is_last = (*p == '\0');
        int flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | (is_last ? final_flags : O_DIRECTORY);
        int next = openat(cur, comp, flags);
        if (next < 0) { int e = errno; close(cur); errno = e; return -1; }
        close(cur);
        cur = next;
    }
    return cur;
}

static int send_error(int fd, uint32_t seq, const char *type, const char *err, const char *extra) {
    StrBuf sb = {0};
    if (sb_append_str(&sb, "{\"type\":\"") != 0 ||
        sb_append_str(&sb, type) != 0 ||
        sb_append_str(&sb, "\",\"seq\":") != 0 ||
        sb_append_uint(&sb, seq) != 0 ||
        sb_append_str(&sb, ",\"error\":\"") != 0 ||
        sb_append_str(&sb, err) != 0 ||
        sb_append_str(&sb, "\"") != 0 ||
        (extra && sb_append_str(&sb, extra) != 0)) {
        free(sb.data);
        return -1;
    }
    if (sb_append_str(&sb, "}") != 0) { free(sb.data); return -1; }
    int rc = send_frame(fd, seq, sb.data, sb.len);
    free(sb.data);
    return rc;
}

static int do_ping(int fd, uint32_t seq) {
    static const char pong[] = "{\"type\":\"pong\",\"ok\":true}";
    return send_frame(fd, seq, pong, sizeof(pong) - 1);
}

static const char *base64_chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static int append_base64(StrBuf *sb, const unsigned char *data, size_t len) {
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = ((uint32_t)data[i] << 16);
        size_t rem = len - i;
        if (rem > 1) v |= ((uint32_t)data[i + 1] << 8);
        if (rem > 2) v |= (uint32_t)data[i + 2];
        char out[4];
        out[0] = base64_chars[(v >> 18) & 63];
        out[1] = base64_chars[(v >> 12) & 63];
        out[2] = rem > 1 ? base64_chars[(v >> 6) & 63] : '=';
        out[3] = rem > 2 ? base64_chars[v & 63] : '=';
        if (sb_append(sb, out, 4) != 0) return -1;
    }
    return 0;
}

static int do_list(int fd, uint32_t seq, const char *raw_path, int root_fd) {
    char rel[MAX_PATH_LEN];
    if (validate_path(raw_path, rel, sizeof(rel)) != 0) {
        return send_error(fd, seq, "list_response", "invalid path", ",\"entries\":[]");
    }
    int dfd = resolve_path(root_fd, rel, O_DIRECTORY);
    if (dfd < 0) {
        int e = errno_to_error(errno);
        return send_error(fd, seq, "list_response", e == EACCES ? "permission denied" : "not found", ",\"entries\":[]");
    }
    struct stat st;
    if (fstat(dfd, &st) != 0 || !S_ISDIR(st.st_mode)) {
        close(dfd);
        return send_error(fd, seq, "list_response", "not a directory", ",\"entries\":[]");
    }
    DIR *d = fdopendir(dup(dfd));
    if (!d) { int e = errno; close(dfd); return send_error(fd, seq, "list_response", e == EACCES ? "permission denied" : "not found", ",\"entries\":[]"); }

    StrBuf sb = {0};
    if (sb_append_str(&sb, "{\"type\":\"list_response\",\"seq\":") != 0 ||
        sb_append_uint(&sb, seq) != 0 ||
        sb_append_str(&sb, ",\"entries\":[") != 0) { free(sb.data); closedir(d); close(dfd); return -1; }

    int count = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        if (count >= MAX_ENTRIES) break;
        struct stat est;
        if (fstatat(dirfd(d), ent->d_name, &est, AT_SYMLINK_NOFOLLOW) != 0) continue;
        const char *ftype = "other";
        uint64_t size = 0;
        if (S_ISDIR(est.st_mode)) ftype = "dir";
        else if (S_ISREG(est.st_mode)) { ftype = "file"; size = (uint64_t)est.st_size; }
        if (count > 0 && sb_append_str(&sb, ",") != 0) { free(sb.data); closedir(d); close(dfd); return -1; }
        if (sb_append_str(&sb, "{\"name\":") != 0 ||
            sb_append_json_string(&sb, ent->d_name) != 0 ||
            sb_append_str(&sb, ",\"type\":\"") != 0 ||
            sb_append_str(&sb, ftype) != 0 ||
            sb_append_str(&sb, "\",\"size\":") != 0 ||
            sb_append_uint(&sb, (uint32_t)size) != 0 ||
            sb_append_str(&sb, "}") != 0) { free(sb.data); closedir(d); close(dfd); return -1; }
        count++;
    }
    if (sb_append_str(&sb, "]}") != 0) { free(sb.data); closedir(d); close(dfd); return -1; }
    closedir(d);
    close(dfd);
    int rc = send_frame(fd, seq, sb.data, sb.len);
    free(sb.data);
    return rc;
}

static int do_read(int fd, uint32_t seq, const char *raw_path, int root_fd) {
    char rel[MAX_PATH_LEN];
    if (validate_path(raw_path, rel, sizeof(rel)) != 0) {
        return send_error(fd, seq, "read_response", "invalid path", ",\"data\":\"\",\"truncated\":false");
    }
    int f = resolve_path(root_fd, rel, O_NOFOLLOW);
    if (f < 0) {
        int e = errno_to_error(errno);
        return send_error(fd, seq, "read_response", e == EACCES ? "permission denied" : "not found", ",\"data\":\"\",\"truncated\":false");
    }
    struct stat st;
    if (fstat(f, &st) != 0 || !S_ISREG(st.st_mode)) {
        close(f);
        return send_error(fd, seq, "read_response", "not found", ",\"data\":\"\",\"truncated\":false");
    }
    size_t size = (size_t)st.st_size;
    if (size > MAX_FILE_SIZE) {
        close(f);
        return send_error(fd, seq, "read_response", "file too large", ",\"data\":\"\",\"truncated\":false");
    }
    unsigned char *buf = (unsigned char *)malloc(size ? size : 1);
    if (!buf) { close(f); return -1; }
    size_t got = 0;
    while (got < size) {
        ssize_t n = read(f, buf + got, size - got);
        if (n < 0) { if (errno == EINTR) continue; free(buf); close(f); return -1; }
        if (n == 0) break;
        got += (size_t)n;
    }
    close(f);
    StrBuf sb = {0};
    if (sb_append_str(&sb, "{\"type\":\"read_response\",\"seq\":") != 0 ||
        sb_append_uint(&sb, seq) != 0 ||
        sb_append_str(&sb, ",\"data\":\"") != 0 ||
        append_base64(&sb, buf, got) != 0 ||
        sb_append_str(&sb, "\",\"size\":") != 0 ||
        sb_append_uint(&sb, (uint32_t)got) != 0 ||
        sb_append_str(&sb, ",\"truncated\":false}") != 0) { free(sb.data); free(buf); return -1; }
    free(buf);
    int rc = send_frame(fd, seq, sb.data, sb.len);
    free(sb.data);
    return rc;
}

static void handle_frame(int fd, int root_fd, uint32_t seq, const unsigned char *payload, size_t plen) {
    if (plen == 0 || plen > MAX_FRAME_LEN) return;
    char *json = (char *)malloc(plen + 1);
    if (!json) return;
    memcpy(json, payload, plen);
    json[plen] = '\0';
    char type[64], path[MAX_PATH_LEN + 16];
    if (json_get_string(json, "type", type, sizeof(type)) == 0) {
        if (strcmp(type, "ping") == 0) do_ping(fd, seq);
        else if (json_get_string(json, "path", path, sizeof(path)) == 0) {
            if (strcmp(type, "list") == 0) do_list(fd, seq, path, root_fd);
            else if (strcmp(type, "read") == 0) do_read(fd, seq, path, root_fd);
        }
    }
    free(json);
}

static int open_serial_raw(void) {
    int fd = open(SERIAL_DEV, O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (fd < 0) return -1;
    struct termios tio;
    if (tcgetattr(fd, &tio) == 0) {
        cfmakeraw(&tio);
        tio.c_cflag = (tio.c_cflag & ~CSIZE) | CS8 | CLOCAL | CREAD;
        cfsetispeed(&tio, B115200);
        cfsetospeed(&tio, B115200);
        tio.c_cc[VMIN] = 1;
        tio.c_cc[VTIME] = 0;
        tcsetattr(fd, TCSANOW, &tio);
    }
    return fd;
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    crc32_init();
    int fd = open_serial_raw();
    if (fd < 0) return 1;
    int root_fd = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (root_fd < 0) return 1;

    size_t cap = 8192, len = 0;
    unsigned char *buf = (unsigned char *)malloc(cap);
    if (!buf) return 1;
    struct pollfd pfd = { .fd = fd, .events = POLLIN };

    for (;;) {
        if (poll(&pfd, 1, 200) <= 0) continue;
        if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) break;
        if (!(pfd.revents & POLLIN)) continue;
        if (len == cap) {
            if (cap >= MAX_FRAME_LEN + 64) {
                memmove(buf, buf + cap - 4, 4);
                len = 4;
            } else {
                cap *= 2;
                unsigned char *nb = (unsigned char *)realloc(buf, cap);
                if (!nb) break;
                buf = nb;
            }
        }
        ssize_t n = read(fd, buf + len, cap - len);
        if (n < 0) { if (errno == EINTR || errno == EAGAIN) continue; break; }
        if (n == 0) continue;
        len += (size_t)n;

        /* Tolerant resync on "FORG" magic. */
        size_t pos = 0;
        for (;;) {
            size_t mag = SIZE_MAX;
            for (size_t i = pos; i + 4 <= len; i++) {
                if (buf[i] == 'F' && buf[i + 1] == 'O' && buf[i + 2] == 'R' && buf[i + 3] == 'G') {
                    mag = i;
                    break;
                }
            }
            if (mag == SIZE_MAX) {
                if (len > 3) {
                    memmove(buf, buf + len - 3, 3);
                    len = 3;
                }
                break;
            }
            if (mag > 0) {
                memmove(buf, buf + mag, len - mag);
                len -= mag;
            }
            if (len < 18) break;
            uint16_t ver = get_be16(buf + 4);
            uint32_t plen = get_be32(buf + 10);
            uint32_t frame_crc = get_be32(buf + 14);
            if (ver != FRAME_VERSION || plen > MAX_FRAME_LEN) {
                memmove(buf, buf + 1, len - 1);
                len--;
                continue;
            }
            if (len < 18 + plen) break;
            uint32_t crc = 0xffffffffu;
            for (size_t i = 0; i < 14; i++) crc = (crc >> 8) ^ crc_table[(crc ^ buf[i]) & 0xffu];
            for (size_t i = 0; i < plen; i++) crc = (crc >> 8) ^ crc_table[(crc ^ buf[18 + i]) & 0xffu];
            crc ^= 0xffffffffu;
            uint32_t seq = get_be32(buf + 6);
            if (crc == frame_crc) {
                handle_frame(fd, root_fd, seq, buf + 18, plen);
                memmove(buf, buf + 18 + plen, len - (18 + plen));
                len -= 18 + plen;
            } else {
                memmove(buf, buf + 1, len - 1);
                len--;
            }
        }
    }
    free(buf);
    close(root_fd);
    close(fd);
    return 0;
}
