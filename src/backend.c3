module eos_forge;

Backend[MAX_BACKENDS] backends;
int backend_count;

fn int noop_init(int handle) @private { return 0; }
fn int noop_start(int handle) @private { return 0; }
fn int noop_pause(int handle) @private { return 0; }
fn int noop_resume(int handle) @private { return 0; }
fn int noop_stop(int handle) @private { return 0; }
fn int noop_destroy(int handle) @private { return 0; }
fn int noop_tick(int handle) @private { return 0; }
fn int noop_display(int handle, int w, int h, int d) @private { return 0; }
fn int noop_key(int handle, int code, int down) @private { return 0; }
fn int noop_mouse(int handle, int dx, int dy, int buttons) @private { return 0; }

fn int register_backend(char* name, int name_len, Backend* vtable)
{
	if (!name || name_len <= 0 || !vtable) return -1;
	for (int i = 0; i < backend_count; i++)
	{
		if ((String)backends[i].name[0:32] == (String)name[:name_len])
		{
			backends[i].init = vtable.init;
			backends[i].start = vtable.start;
			backends[i].pause = vtable.pause;
			backends[i].resume = vtable.resume;
			backends[i].stop = vtable.stop;
			backends[i].destroy = vtable.destroy;
			backends[i].tick = vtable.tick;
			backends[i].set_display = vtable.set_display;
			backends[i].key = vtable.key;
			backends[i].mouse = vtable.mouse;
			emit((int)EventType.BACKEND, i + 1, "backend updated");
			return i + 1;
		}
	}
	if (backend_count >= MAX_BACKENDS)
	{
		emit((int)EventType.ERROR, 0, "backend registry is full");
		return -1;
	}
	Backend* slot = &backends[backend_count];
	*slot = {};
	slot.id = backend_count + 1;
	copy_string(slot.name[0:32].ptr, 32, (String)name[:name_len]);
	slot.init = vtable.init;
	slot.start = vtable.start;
	slot.pause = vtable.pause;
	slot.resume = vtable.resume;
	slot.stop = vtable.stop;
	slot.destroy = vtable.destroy;
	slot.tick = vtable.tick;
	slot.set_display = vtable.set_display;
	slot.key = vtable.key;
	slot.mouse = vtable.mouse;
	backend_count++;
	emit((int)EventType.BACKEND, slot.id, "backend registered");
	return slot.id;
}

fn Backend* find_backend(int id)
{
	if (id < 1 || id > backend_count) return null;
	return &backends[id - 1];
}

fn void register_noop_backend()
{
	Backend vtable;
	vtable.init = &noop_init;
	vtable.start = &noop_start;
	vtable.pause = &noop_pause;
	vtable.resume = &noop_resume;
	vtable.stop = &noop_stop;
	vtable.destroy = &noop_destroy;
	vtable.tick = &noop_tick;
	vtable.set_display = &noop_display;
	vtable.key = &noop_key;
	vtable.mouse = &noop_mouse;
	register_backend("null", 4, &vtable);
}
