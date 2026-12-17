module eos_forge;

// C ABI exported to the JavaScript host. Signatures and names are stable.
// See docs/ABI.md for the full description.

fn int eos_version() @export("eos_version") => 1;

fn int eos_config_validate(char* json, int len, char* err, int err_len) @export("eos_config_validate")
{
	Config config;
	return parse_config(json, len, err, err_len, &config) ? 0 : -1;
}

fn int eos_machine_create(char* json, int len, char* err, int err_len) @export("eos_machine_create")
{
	return machine_create(json, len, err, err_len);
}

fn int eos_machine_destroy(int handle) @export("eos_machine_destroy") => machine_destroy(handle);
fn int eos_machine_set_backend(int handle, int backend_id) @export("eos_machine_set_backend") => machine_set_backend(handle, backend_id);
fn int eos_machine_state(int handle) @export("eos_machine_state")
{
	Machine* m = find_machine(handle);
	if (m == null) return -1;
	return (int)m.state;
}
fn int eos_machine_start(int handle) @export("eos_machine_start") => machine_start(handle);
fn int eos_machine_pause(int handle) @export("eos_machine_pause") => machine_pause(handle);
fn int eos_machine_resume(int handle) @export("eos_machine_resume") => machine_resume(handle);
fn int eos_machine_stop(int handle) @export("eos_machine_stop") => machine_stop(handle);
fn int eos_machine_tick(int handle) @export("eos_machine_tick") => machine_tick(handle);

fn int eos_backend_register(char* name, int name_len, void* vtable) @export("eos_backend_register")
{
	return register_backend(name, name_len, (Backend*)vtable);
}

fn int eos_backend_count() @export("eos_backend_count") => backend_count;

fn int eos_event_count() @export("eos_event_count") => pending_events();
fn int eos_event_pop(char* out, int out_len) @export("eos_event_pop") => pop_event(out, out_len);

fn int eos_event_emit(int type, int code, char* msg, int len) @export("eos_event_emit")
{
	if (type < 1 || type > 9) return -1;
	String message = (String)msg[:len];
	emit(type, code, message);
	return 0;
}

fn int eos_display_attach(int handle, int width, int height, int depth) @export("eos_display_attach")
{
	return machine_display(handle, width, height, depth);
}

fn int eos_input_key(int handle, int code, int down) @export("eos_input_key")
{
	return machine_key(handle, code, down);
}

fn int eos_input_mouse(int handle, int dx, int dy, int buttons) @export("eos_input_mouse")
{
	return machine_mouse(handle, dx, dy, buttons);
}

// Reverse-CSM introspection. These functions expose the capability model from
// lib/rcsm.c3l without changing the existing machine ABI.
fn uint eos_rcsm_caps() @export("eos_rcsm_caps") => host_rcsm_caps();

fn int eos_rcsm_windows11_ready(uint bits) @export("eos_rcsm_windows11_ready")
{
	return host_rcsm_windows11_ready(bits);
}

fn int eos_rcsm_status_name(int code, char* out, int out_len) @export("eos_rcsm_status_name")
{
	return host_rcsm_status_name(code, out, out_len);
}
