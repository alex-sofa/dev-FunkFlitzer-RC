"""H.264 Annex B helpers: NAL units, key frames, in-band SPS / PPS.

A browser can only start decoding at an IDR picture that is preceded by SPS and PPS in the stream (the SDP of our WebRTC offer carries no
sprop-parameter-sets). Cameras differ: some repeat SPS / PPS before every IDR, some only at the start. HeaderCache makes sure every key frame we send has them."""

NAL_SLICE, NAL_IDR, NAL_SEI, NAL_SPS, NAL_PPS, NAL_AUD = 1, 5, 6, 7, 8, 9
START4 = b"\x00\x00\x00\x01"


def split_nals(buf):
    """The NAL units of an Annex B buffer (start codes 00 00 01 or 00 00 00 01), without the start codes."""
    nals = []
    i = buf.find(b"\x00\x00\x01")
    while i >= 0:
        start = i + 3
        j = buf.find(b"\x00\x00\x01", start)
        end = len(buf) if j < 0 else j
        while end > start and buf[end - 1] == 0 and j >= 0:   # the zero of a four byte start code belongs to the start code
            end -= 1
        if end > start:
            nals.append(bytes(buf[start:end]))
        i = j
    return nals


def nal_type(nal):
    return nal[0] & 0x1F


def join_nals(nals):
    """NAL units back to Annex B with four byte start codes."""
    return b"".join(START4 + n for n in nals)


def is_key(nals):
    """True when the access unit holds an IDR slice."""
    return any(nal_type(n) == NAL_IDR for n in nals)


def profile_info(sps):
    """(profile_idc, constraint flags, level_idc) of an SPS NAL, e.g. (66, 0xC0, 31) = constrained baseline level 3.1."""
    return sps[1], sps[2], sps[3]


class HeaderCache:
    """Remembers the latest SPS and PPS and puts them in front of every key frame that lacks them. Returns (annexb_bytes, is_key)."""

    def __init__(self):
        self.sps = None
        self.pps = None

    def process(self, au):
        nals = split_nals(au)
        for n in nals:
            t = nal_type(n)
            if t == NAL_SPS:
                self.sps = n
            elif t == NAL_PPS:
                self.pps = n
        key = is_key(nals)
        if key:
            types = {nal_type(n) for n in nals}
            if NAL_SPS not in types and self.sps:
                nals = [self.sps] + nals
            if NAL_PPS not in types and self.pps:
                i = next((k + 1 for k, n in enumerate(nals) if nal_type(n) == NAL_SPS), 0)
                nals = nals[:i] + [self.pps] + nals[i:]
            return join_nals(nals), True
        return (au if au[:4] == START4 else join_nals(nals)), False

    def ready(self):
        return self.sps is not None and self.pps is not None
