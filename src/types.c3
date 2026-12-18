module eos_forge;

// Stable numeric ABI shared with the JavaScript host (see docs/ABI.md).
// Ordinals are the ABI codes; NONE occupies 0 so READY is 1.
enum EventType
{
	NONE,
	READY,
	WARNING,
	ERROR,
	STATE,
	BOOT,
	DISPLAY,
	INPUT,
	BACKEND,
	SERIAL,
}

enum MachineState
{
	NEW,
	READY,
	RUNNING,
	PAUSED,
	STOPPED,
	ERROR,
}

enum BackendKind
{
	INVALID,
	QEMU_WASM,
	NULL,
}

enum FirmwareKind
{
	AUTO,
	BIOS,
	UEFI,
}

const int MAX_NAME_LEN = 64;
const int MAX_MACHINES = 8;
const int MAX_BACKENDS = 4;
const int MAX_MEDIA = 8;
const int MAX_EVENTS = 128;
const int MAX_EVENT_MSG = 160;

struct Config
{
	int version;
	char[MAX_NAME_LEN] name;
	BackendKind backend;
	uint memory;
	uint vga_memory;
	bool keyboard;
	bool mouse;
	int display_width;
	int display_height;
	int display_depth;
	int media_count;
	int boot_order; // 0 auto, 1 floppy, 2 cdrom, 3 hdd
	int firmware; // FirmwareKind; UEFI is currently rejected
	int filesystem_kind; // 0 none, 1 basefs+baseurl, 2 proxy_url
	bool bzimage_initrd_from_filesystem;
}

struct Event
{
	EventType type;
	int code;
	int msg_len;
	char[MAX_EVENT_MSG] msg;
}

alias BackendInit = fn int(int handle);
alias BackendStart = fn int(int handle);
alias BackendPause = fn int(int handle);
alias BackendResume = fn int(int handle);
alias BackendStop = fn int(int handle);
alias BackendDestroy = fn int(int handle);
alias BackendTick = fn int(int handle);
alias BackendDisplay = fn int(int handle, int width, int height, int depth);
alias BackendKey = fn int(int handle, int code, int down);
alias BackendMouse = fn int(int handle, int dx, int dy, int buttons);

// The layout of this struct is part of the host ABI. All fields are 32-bit
// WebAssembly table indices / integers, in this exact order.
struct Backend
{
	int id;
	char[32] name;
	BackendInit init;
	BackendStart start;
	BackendPause pause;
	BackendResume resume;
	BackendStop stop;
	BackendDestroy destroy;
	BackendTick tick;
	BackendDisplay set_display;
	BackendKey key;
	BackendMouse mouse;
}

struct Machine
{
	int handle;
	bool used;
	bool backend_initialized;
	MachineState state;
	int backend_id;
	Config config;
	int display_width;
	int display_height;
	int display_depth;
}
