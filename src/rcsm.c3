module eos_forge;
import rcsm;

// Thin bridge between the C3 core and the rcsm source library. The numeric
// capability bits are part of the JS host ABI; see docs/RCSM.md.

fn uint host_rcsm_caps() => rcsm::rcsm_caps_bits_for(RcsmBackendKind.V86_64_SEABIOS);

fn int host_rcsm_windows11_ready(uint bits) => rcsm::rcsm_bits_can_boot_windows11(bits) ? 1 : 0;

fn int host_rcsm_status_name(int code, char* out, int out_len)
{
    if (out == null || out_len <= 0) return -1;
    String name = rcsm::efi_status_name((EfiStatus)code);
    int n = (int)name.len;
    if (n >= out_len) n = out_len - 1;
    for (int i = 0; i < n; i++) out[i] = name[i];
    out[n] = 0;
    return n;
}
