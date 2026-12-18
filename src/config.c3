module eos_forge;
import std::encoding::json;
import std::collections::object;

const uint MIN_MEMORY = 16 * 1024 * 1024;
const uint MAX_MEMORY = 1024 * 1024 * 1024;
const uint MIN_VGA_MEMORY = 1024 * 1024;
const uint MAX_VGA_MEMORY = 64 * 1024 * 1024;

fn bool get_required_int(Object* root, String key, int* out, char* err, int err_len, String message)
{
	int? value = root.get_int(key);
	if (catch value)
	{
		set_error(err, err_len, message);
		return false;
	}
	*out = value;
	return true;
}

fn bool get_required_string(Object* root, String key, String* out, char* err, int err_len, String message)
{
	String? value = root.get_string(key);
	if (catch value)
	{
		set_error(err, err_len, message);
		return false;
	}
	*out = value;
	return true;
}

fn int get_optional_int(Object* root, String key, int fallback)
{
	int? value = root.get_int(key);
	if (catch value) return fallback;
	return value;
}

fn bool get_optional_bool(Object* root, String key, bool fallback)
{
	bool? value = root.get_bool(key);
	if (catch value) return fallback;
	return value;
}

fn bool known_key(String key)
{
	return key == "version" || key == "name" || key == "backend" || key == "memory"
		|| key == "vga_memory" || key == "bios" || key == "vga_bios" || key == "media"
		|| key == "devices" || key == "display" || key == "boot_order" || key == "firmware"
		|| key == "filesystem" || key == "bzimage_initrd_from_filesystem" || key == "comment"
		|| key == "qemu_wasm" || key == "qemu_js" || key == "kernel" || key == "initrd"
		|| key == "cmdline" || key == "ovmf_code" || key == "ovmf_vars";
}

fn bool validate_media(Object* root, Config* config, char* err, int err_len)
{
	Object*? media = root.get("media");
	if (catch media) return true;
	if (!media.is_array())
	{
		set_error(err, err_len, "config: media must be an array");
		return false;
	}
	if (media.len() > MAX_MEDIA)
	{
		set_error(err, err_len, "config: media has too many entries");
		return false;
	}
	for (sz i = 0; i < media.len(); i++)
	{
		Object* item = media.get_at(i);
		if (!item.is_map())
		{
			set_error(err, err_len, "config: media entries must be objects");
			return false;
		}
		String? type = item.get_string("type");
		if (catch type)
		{
			set_error(err, err_len, "config: media entry is missing 'type'");
			return false;
		}
		if (type != "fda" && type != "fdb" && type != "cdrom" && type != "hda"
			&& type != "hdb" && type != "bzimage" && type != "initrd" && type != "multiboot")
		{
			set_error(err, err_len, "config: unsupported media type");
			return false;
		}
		String? url = item.get_string("url");
		if (catch url)
		{
			set_error(err, err_len, "config: media entry is missing 'url'");
			return false;
		}
		config.media_count++;
	}
	return true;
}

fn bool validate_firmware(Object* root, Config* config, char* err, int err_len)
{
	String? firmware = root.get_string("firmware");
	if (catch firmware)
	{
		config.firmware = (int)FirmwareKind.AUTO;
		return true;
	}
	if (firmware == "auto" || firmware == "bios")
	{
		config.firmware = (int)FirmwareKind.BIOS;
		return true;
	}
	if (firmware == "uefi")
	{
		// QEMU WASM backend supports both SeaBIOS and OVMF UEFI firmware.
		config.firmware = (int)FirmwareKind.UEFI;
		return true;
	}
	set_error(err, err_len, "config: firmware must be auto, bios or uefi");
	return false;
}

fn bool validate_filesystem(Object* root, Config* config, char* err, int err_len)
{
	config.filesystem_kind = 0;
	config.bzimage_initrd_from_filesystem = false;

	Object*? fs = root.get("filesystem");
	if (catch fs)
	{
		// Optional section; defaults above.
	}
	else
	{
		if (!fs.is_map())
		{
			set_error(err, err_len, "config: 'filesystem' must be an object");
			return false;
		}

		String? basefs = fs.get_string("basefs");
		bool has_basefs = true;
		if (catch basefs) has_basefs = false;
		String? baseurl = fs.get_string("baseurl");
		bool has_baseurl = true;
		if (catch baseurl) has_baseurl = false;
		String? proxy = fs.get_string("proxy_url");
		bool has_proxy = true;
		if (catch proxy) has_proxy = false;

		if (has_basefs != has_baseurl)
		{
			set_error(err, err_len, "config: filesystem.basefs and filesystem.baseurl must be set together");
			return false;
		}
		if (has_basefs == has_proxy)
		{
			set_error(err, err_len, "config: filesystem needs either basefs+baseurl or proxy_url");
			return false;
		}
		config.filesystem_kind = has_basefs ? 1 : 2;
	}

	config.bzimage_initrd_from_filesystem = get_optional_bool(root, "bzimage_initrd_from_filesystem", false);
	if (config.bzimage_initrd_from_filesystem && config.filesystem_kind != 1)
	{
		set_error(err, err_len, "config: bzimage_initrd_from_filesystem requires filesystem.basefs");
		return false;
	}
	return true;
}

fn bool parse_config(char* json, int len, char* err, int err_len, Config* out)
{
	*out = {};
	if (!json || len <= 0)
	{
		set_error(err, err_len, "config: empty configuration");
		return false;
	}
	String source = (String)json[:len];
	Object*? root = source.parse_json(tmem, JSON);
	if (catch root)
	{
		set_error(err, err_len, "config: invalid JSON");
		return false;
	}
	if (!root.is_map())
	{
		set_error(err, err_len, "config: root must be an object");
		return false;
	}

	int version = 0;
	if (!get_required_int(root, "version", &version, err, err_len, "config: missing 'version'")) return false;
	if (version != 1)
	{
		set_error(err, err_len, "config: unsupported version (expected 1)");
		return false;
	}
	out.version = version;

	String name;
	if (!get_required_string(root, "name", &name, err, err_len, "config: missing 'name'")) return false;
	if (name.len == 0 || name.len >= MAX_NAME_LEN)
	{
		set_error(err, err_len, "config: 'name' must be 1..63 characters");
		return false;
	}
	copy_string(out.name[0:MAX_NAME_LEN].ptr, MAX_NAME_LEN, name);

	String backend;
	if (!get_required_string(root, "backend", &backend, err, err_len, "config: missing 'backend'")) return false;
	if (backend == "qemu_wasm" || backend == "x86_64")
	{
		out.backend = BackendKind.QEMU_WASM;
	}
	else if (backend == "null")
	{
		out.backend = BackendKind.NULL;
	}
	else
	{
		set_error(err, err_len, "config: backend must be 'qemu_wasm' or 'null'");
		return false;
	}

	int memory = 0;
	if (!get_required_int(root, "memory", &memory, err, err_len, "config: missing 'memory'")) return false;
	if (memory < (int)MIN_MEMORY || memory > (int)MAX_MEMORY || !is_power_of_two((uint)memory))
	{
		set_error(err, err_len, "config: 'memory' must be a power of two in 16 MiB..1 GiB");
		return false;
	}
	out.memory = (uint)memory;

	int vga_memory = get_optional_int(root, "vga_memory", 8 * 1024 * 1024);
	if (vga_memory < (int)MIN_VGA_MEMORY || vga_memory > (int)MAX_VGA_MEMORY || !is_power_of_two((uint)vga_memory))
	{
		set_error(err, err_len, "config: 'vga_memory' must be a power of two in 1..64 MiB");
		return false;
	}
	out.vga_memory = (uint)vga_memory;

	String? boot_order = root.get_string("boot_order");
	if (catch boot_order)
	{
		out.boot_order = 0;
	}
	else if (boot_order == "floppy")
	{
		out.boot_order = 1;
	}
	else if (boot_order == "cdrom")
	{
		out.boot_order = 2;
	}
	else if (boot_order == "hdd")
	{
		out.boot_order = 3;
	}
	else if (boot_order == "auto")
	{
		out.boot_order = 0;
	}
	else
	{
		set_error(err, err_len, "config: boot_order must be auto, floppy, cdrom or hdd");
		return false;
	}

	// QEMU WASM backend requires qemu_wasm and qemu_js WASM artifact paths.
	if (out.backend == BackendKind.QEMU_WASM)
	{
		String? qemu_wasm = root.get_string("qemu_wasm");
		if (catch qemu_wasm)
		{
			set_error(err, err_len, "config: qemu_wasm backend requires 'qemu_wasm'");
			return false;
		}
		String? qemu_js = root.get_string("qemu_js");
		if (catch qemu_js)
		{
			set_error(err, err_len, "config: qemu_wasm backend requires 'qemu_js'");
			return false;
		}
	}

	out.keyboard = true;
	out.mouse = true;
	Object*? devices = root.get("devices");
	if (catch devices)
	{
		// Optional section, defaults above.
	}
	else
	{
		if (!devices.is_map())
		{
			set_error(err, err_len, "config: 'devices' must be an object");
			return false;
		}
		out.keyboard = get_optional_bool(devices, "keyboard", true);
		out.mouse = get_optional_bool(devices, "mouse", true);
	}

	out.display_width = 1024;
	out.display_height = 768;
	out.display_depth = 32;
	Object*? display = root.get("display");
	if (catch display)
	{
		// Optional section, defaults above.
	}
	else
	{
		if (!display.is_map())
		{
			set_error(err, err_len, "config: 'display' must be an object");
			return false;
		}
		out.display_width = get_optional_int(display, "width", 1024);
		out.display_height = get_optional_int(display, "height", 768);
		out.display_depth = get_optional_int(display, "depth", 32);
		if (out.display_width < 1 || out.display_width > 8192
			|| out.display_height < 1 || out.display_height > 8192
			|| (out.display_depth != 8 && out.display_depth != 16
				&& out.display_depth != 24 && out.display_depth != 32))
		{
			set_error(err, err_len, "config: invalid display mode");
			return false;
		}
	}

	if (!validate_media(root, out, err, err_len)) return false;
	if (!validate_firmware(root, out, err, err_len)) return false;
	if (!validate_filesystem(root, out, err, err_len)) return false;

	root.@each_entry(; String key, Object* value)
	{
		if (!known_key(key)) emit((int)EventType.WARNING, 0, "unknown configuration key");
	};
	return true;
}

fn void config_validates_minimal() @test
{
	Config config;
	char[256] err;
	String json = "{\"version\":1,\"name\":\"test\",\"backend\":\"null\",\"memory\":33554432}";
	assert(parse_config(json.ptr, (int)json.len, err[0:256].ptr, 256, &config));
	assert(config.version == 1);
	assert(config.memory == 33554432);
	assert(config.backend == BackendKind.NULL);
	assert((String)config.name[0:4] == "test");
	assert(config.display_width == 1024);
	assert(config.keyboard);
}

fn void config_rejects_bad_input() @test
{
	Config config;
	char[256] err;
	String bad_json = "{not json";
	assert(!parse_config(bad_json.ptr, (int)bad_json.len, err[0:256].ptr, 256, &config));
	String bad_version = "{\"version\":2,\"name\":\"t\",\"backend\":\"null\",\"memory\":33554432}";
	assert(!parse_config(bad_version.ptr, (int)bad_version.len, err[0:256].ptr, 256, &config));
	assert((String)err[0:40] == "config: unsupported version (expected 1)");
	String bad_memory = "{\"version\":1,\"name\":\"t\",\"backend\":\"null\",\"memory\":1000}";
	assert(!parse_config(bad_memory.ptr, (int)bad_memory.len, err[0:256].ptr, 256, &config));
	String missing_qemu = "{\"version\":1,\"name\":\"t\",\"backend\":\"qemu_wasm\",\"memory\":33554432}";
	assert(!parse_config(missing_qemu.ptr, (int)missing_qemu.len, err[0:256].ptr, 256, &config));
}

fn void config_rejects_invalid_firmware() @test
{
	Config config;
	char[256] err;
	String json = "{\"version\":1,\"name\":\"t\",\"backend\":\"null\",\"memory\":33554432,\"firmware\":\"xen\"}";
	assert(!parse_config(json.ptr, (int)json.len, err[0:256].ptr, 256, &config));
	assert(err[0] != 0);
}

fn void config_validates_filesystem_bridge() @test
{
	Config config;
	char[256] err;
	String json = "{\"version\":1,\"name\":\"t\",\"backend\":\"qemu_wasm\",\"memory\":33554432,\"qemu_wasm\":\"qemu.wasm\",\"qemu_js\":\"qemu.js\",\"filesystem\":{\"basefs\":\"basefs.json\",\"baseurl\":\"files\"},\"bzimage_initrd_from_filesystem\":true}";
	assert(parse_config(json.ptr, (int)json.len, err[0:256].ptr, 256, &config));
	assert(config.filesystem_kind == 1);
	assert(config.bzimage_initrd_from_filesystem);

	String proxy = "{\"version\":1,\"name\":\"t\",\"backend\":\"qemu_wasm\",\"memory\":33554432,\"qemu_wasm\":\"qemu.wasm\",\"qemu_js\":\"qemu.js\",\"filesystem\":{\"proxy_url\":\"ws://localhost:9000\"}}";
	assert(parse_config(proxy.ptr, (int)proxy.len, err[0:256].ptr, 256, &config));
	assert(config.filesystem_kind == 2);
	assert(!config.bzimage_initrd_from_filesystem);
}
