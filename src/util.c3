module eos_forge;

// Small, allocation-free helpers: the core API may be called from the host at
// any time, including before the C3 allocator is set up.

fn void copy_string(char* dst, int dst_len, String src)
{
	if (!dst || dst_len <= 0) return;
	int n = (int)src.len;
	if (n > dst_len - 1) n = dst_len - 1;
	for (int i = 0; i < n; i++) dst[i] = src.ptr[i];
	dst[n] = 0;
}

fn void set_error(char* err, int err_len, String msg)
{
	copy_string(err, err_len, msg);
}

fn int int_to_string(int value, char* out, int out_len)
{
	if (!out || out_len <= 1) return 0;
	bool negative = value < 0;
	uint v = negative ? (uint)(-value) : (uint)value;
	char[16] tmp;
	int n = 0;
	if (v == 0)
	{
		tmp[0] = '0';
		n = 1;
	}
	while (v > 0)
	{
		tmp[n++] = (char)('0' + (int)(v % 10));
		v /= 10;
	}
	int pos = 0;
	if (negative && pos < out_len - 1) out[pos++] = '-';
	while (n > 0 && pos < out_len - 1) out[pos++] = tmp[--n];
	out[pos] = 0;
	return pos;
}

fn void append_string(char* dst, int cap, int* offset, String src)
{
	if (!dst || cap <= 0 || !offset) return;
	int pos = *offset;
	for (int i = 0; i < (int)src.len && pos < cap - 1; i++) dst[pos++] = src.ptr[i];
	dst[pos] = 0;
	*offset = pos;
}

fn void append_int(char* dst, int cap, int* offset, int value)
{
	char[16] tmp;
	int n = int_to_string(value, tmp[0:16].ptr, 16);
	append_string(dst, cap, offset, (String)tmp[:n]);
}

fn bool is_power_of_two(uint value) => value != 0 && (value & (value - 1)) == 0;
