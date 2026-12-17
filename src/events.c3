module eos_forge;

Event[MAX_EVENTS] event_queue;
int event_head;
int event_len;

fn void emit(int type, int code, String msg)
{
	if (event_len == MAX_EVENTS)
	{
		event_head = (event_head + 1) % MAX_EVENTS;
		event_len--;
	}
	Event* e = &event_queue[(event_head + event_len) % MAX_EVENTS];
	*e = {};
	e.type = (EventType)type;
	e.code = code;
	int n = (int)msg.len;
	if (n > MAX_EVENT_MSG - 1) n = MAX_EVENT_MSG - 1;
	copy_string(e.msg[0:MAX_EVENT_MSG].ptr, MAX_EVENT_MSG, msg);
	e.msg_len = n;
	event_len++;
}

fn int pending_events() => event_len;

fn int pop_event(char* out, int out_len)
{
	if (event_len == 0) return 0;
	Event* e = &event_queue[event_head];
	event_head = (event_head + 1) % MAX_EVENTS;
	event_len--;

	int offset = 0;
	append_int(out, out_len, &offset, (int)e.type);
	if (offset >= out_len - 1) return 1;
	out[offset++] = '|';
	append_int(out, out_len, &offset, e.code);
	if (offset >= out_len - 1) return 1;
	out[offset++] = '|';
	append_string(out, out_len, &offset, (String)e.msg[0:e.msg_len]);
	return 1;
}

fn void event_queue_roundtrip() @test
{
	event_head = 0;
	event_len = 0;
	emit((int)EventType.WARNING, 42, "careful");
	emit((int)EventType.ERROR, 7, "failed");
	char[256] buf;
	int n = pop_event(buf[0:256].ptr, 256);
	assert(n == 1);
	assert((String)buf[0:12] == "2|42|careful");
	n = pop_event(buf[0:256].ptr, 256);
	assert(n == 1);
	assert((String)buf[0:10] == "3|7|failed");
	assert(pop_event(buf[0:256].ptr, 256) == 0);
}
