module eos_forge;

Machine[MAX_MACHINES] machines;

fn Machine* find_machine(int handle)
{
	if (handle < 1 || handle > MAX_MACHINES) return null;
	Machine* m = &machines[handle - 1];
	return m.used ? m : null;
}

fn void set_state(Machine* m, MachineState state, String message)
{
	m.state = state;
	emit((int)EventType.STATE, (int)state, message);
}

fn int machine_create(char* json, int len, char* err, int err_len)
{
	Config config;
	if (!parse_config(json, len, err, err_len, &config)) return -1;
	for (int i = 0; i < MAX_MACHINES; i++)
	{
		if (!machines[i].used)
		{
			Machine* m = &machines[i];
			*m = {};
			m.used = true;
			m.handle = i + 1;
			m.config = config;
			m.display_width = config.display_width;
			m.display_height = config.display_height;
			m.display_depth = config.display_depth;
			m.state = MachineState.READY;
			emit((int)EventType.STATE, (int)MachineState.READY, "machine created");
			return m.handle;
		}
	}
	set_error(err, err_len, "machine: registry is full");
	return -1;
}

fn int machine_set_backend(int handle, int backend_id)
{
	Machine* m = find_machine(handle);
	if (!m) return -1;
	if (m.state != MachineState.READY && m.state != MachineState.STOPPED)
	{
		emit((int)EventType.ERROR, 0, "backend can only be changed before starting/stopping");
		return -1;
	}
	if (!find_backend(backend_id))
	{
		emit((int)EventType.ERROR, 0, "unknown backend id");
		return -1;
	}
	m.backend_id = backend_id;
	m.backend_initialized = false;
	emit((int)EventType.BACKEND, backend_id, "backend attached to machine");
	return 0;
}

fn int machine_start(int handle)
{
	Machine* m = find_machine(handle);
	if (!m) return -1;
	if (m.state != MachineState.READY && m.state != MachineState.STOPPED)
	{
		emit((int)EventType.ERROR, 0, "machine cannot be started in its current state");
		return -1;
	}
	Backend* backend = find_backend(m.backend_id);
	if (!backend)
	{
		emit((int)EventType.ERROR, 0, "machine has no backend");
		set_state(m, MachineState.ERROR, "start failed");
		return -1;
	}
	if (!m.backend_initialized)
	{
		int rc = backend.init(handle);
		if (rc != 0)
		{
			emit((int)EventType.ERROR, rc, "backend initialization failed");
			set_state(m, MachineState.ERROR, "start failed");
			return -1;
		}
		m.backend_initialized = true;
	}
	int rc = backend.start(handle);
	if (rc != 0)
	{
		emit((int)EventType.ERROR, rc, "backend start failed");
		set_state(m, MachineState.ERROR, "start failed");
		return -1;
	}
	set_state(m, MachineState.RUNNING, "machine running");
	return 0;
}

fn int machine_pause(int handle)
{
	Machine* m = find_machine(handle);
	if (!m || m.state != MachineState.RUNNING) return -1;
	Backend* backend = find_backend(m.backend_id);
	if (backend) backend.pause(handle);
	set_state(m, MachineState.PAUSED, "machine paused");
	return 0;
}

fn int machine_resume(int handle)
{
	Machine* m = find_machine(handle);
	if (!m || m.state != MachineState.PAUSED) return -1;
	Backend* backend = find_backend(m.backend_id);
	if (backend) backend.resume(handle);
	set_state(m, MachineState.RUNNING, "machine resumed");
	return 0;
}

fn int machine_stop(int handle)
{
	Machine* m = find_machine(handle);
	if (!m) return -1;
	if (m.state == MachineState.STOPPED) return 0;
	Backend* backend = find_backend(m.backend_id);
	if (backend) backend.stop(handle);
	set_state(m, MachineState.STOPPED, "machine stopped");
	return 0;
}

fn int machine_destroy(int handle)
{
	Machine* m = find_machine(handle);
	if (!m) return -1;
	Backend* backend = find_backend(m.backend_id);
	if (backend && m.backend_initialized) backend.destroy(handle);
	*m = {};
	return 0;
}

fn int machine_tick(int handle)
{
	Machine* m = find_machine(handle);
	if (!m || m.state != MachineState.RUNNING) return -1;
	Backend* backend = find_backend(m.backend_id);
	return backend ? backend.tick(handle) : -1;
}

fn int machine_display(int handle, int width, int height, int depth)
{
	Machine* m = find_machine(handle);
	if (!m || width < 1 || height < 1) return -1;
	m.display_width = width;
	m.display_height = height;
	m.display_depth = depth;
	Backend* backend = find_backend(m.backend_id);
	if (backend) backend.set_display(handle, width, height, depth);
	emit((int)EventType.DISPLAY, 0, "display attached");
	return 0;
}

fn int machine_key(int handle, int code, int down)
{
	Machine* m = find_machine(handle);
	if (!m) return -1;
	Backend* backend = find_backend(m.backend_id);
	if (!backend) return -1;
	int rc = backend.key(handle, code, down);
	emit((int)EventType.INPUT, code, down ? "key down" : "key up");
	return rc;
}

fn int machine_mouse(int handle, int dx, int dy, int buttons)
{
	Machine* m = find_machine(handle);
	if (!m) return -1;
	Backend* backend = find_backend(m.backend_id);
	return backend ? backend.mouse(handle, dx, dy, buttons) : -1;
}

fn void init_engine()
{
	register_noop_backend();
}

fn void lifecycle_with_noop_backend() @test
{
	init_engine();
	char[256] err;
	String json = "{\"version\":1,\"name\":\"test\",\"backend\":\"null\",\"memory\":33554432}";
	int handle = machine_create(json.ptr, (int)json.len, err[0:256].ptr, 256);
	assert(handle > 0);
	assert(machines[handle - 1].state == MachineState.READY);
	assert(machine_set_backend(handle, 1) == 0);
	assert(machine_start(handle) == 0);
	assert(machines[handle - 1].state == MachineState.RUNNING);
	assert(machine_tick(handle) == 0);
	assert(machine_pause(handle) == 0);
	assert(machine_resume(handle) == 0);
	assert(machine_stop(handle) == 0);
	assert(machine_destroy(handle) == 0);
	assert(find_machine(handle) == null);
}
