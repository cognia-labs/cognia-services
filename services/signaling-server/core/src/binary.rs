//! Compact binary data-lane framing shared by the axum server and Cloudflare Worker.
//!
//! Format (18-byte fixed header + opaque AES-256-GCM ciphertext & 16-byte tag):
//! - Byte 0:       `magic` (`0xC1` = Cognia binary data frame)
//! - Byte 1:       `opcode` (`0x01` = relay binary data)
//! - Bytes 2..10:  `session_epoch_tag` (`u64` big-endian; truncated SHA-256 of sender session+epoch)
//! - Bytes 10..18: `seq` (`u64` big-endian; monotonic data-lane sequence starting at 1)
//! - Bytes 18..:   opaque ciphertext (minimum 16-byte GCM tag + 1-byte inner flags)
//!
//! Both backends inspect only the 2-byte prefix and total length, apply byte-rate
//! and 24h room-quota checks, and forward the bytes verbatim without JSON parsing.

pub const BINARY_DATA_MAGIC: u8 = 0xC1;
pub const BINARY_DATA_OPCODE_RELAY: u8 = 0x01;
pub const BINARY_DATA_HEADER_BYTES: usize = 18;
/// Minimum ciphertext bytes: 1-byte inner flags + 16-byte AES-GCM authentication tag.
pub const BINARY_DATA_MIN_CIPHERTEXT_BYTES: usize = 17;
pub const BINARY_DATA_MIN_FRAME_BYTES: usize =
    BINARY_DATA_HEADER_BYTES + BINARY_DATA_MIN_CIPHERTEXT_BYTES;
/// Maximum binary data frame size on the wire: 48 KiB payload + 256 B headroom.
/// Safely below the 64 KiB WebSocket message cap and well within the 128 KiB initial mux window.
pub const BINARY_DATA_MAX_FRAME_BYTES: usize = 48 * 1024 + 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BinaryDataHeader {
    pub magic: u8,
    pub opcode: u8,
    pub session_epoch_tag: u64,
    pub seq: u64,
}

/// Fast prefix check distinguishing a valid binary relay data frame from unsupported binary payloads.
pub fn is_binary_relay_frame(bytes: &[u8]) -> bool {
    bytes.len() >= BINARY_DATA_MIN_FRAME_BYTES
        && bytes[0] == BINARY_DATA_MAGIC
        && bytes[1] == BINARY_DATA_OPCODE_RELAY
}

/// Parse the 18-byte fixed header of a binary relay data frame.
pub fn parse_binary_data_header(bytes: &[u8]) -> Option<BinaryDataHeader> {
    if !is_binary_relay_frame(bytes) {
        return None;
    }
    let session_epoch_tag = u64::from_be_bytes(bytes[2..10].try_into().ok()?);
    let seq = u64::from_be_bytes(bytes[10..18].try_into().ok()?);
    if seq == 0 {
        return None;
    }
    Some(BinaryDataHeader {
        magic: bytes[0],
        opcode: bytes[1],
        session_epoch_tag,
        seq,
    })
}

/// Encode the 18-byte fixed header for a binary relay data frame.
pub fn encode_binary_data_header(session_epoch_tag: u64, seq: u64) -> [u8; BINARY_DATA_HEADER_BYTES] {
    let mut header = [0u8; BINARY_DATA_HEADER_BYTES];
    header[0] = BINARY_DATA_MAGIC;
    header[1] = BINARY_DATA_OPCODE_RELAY;
    header[2..10].copy_from_slice(&session_epoch_tag.to_be_bytes());
    header[10..18].copy_from_slice(&seq.to_be_bytes());
    header
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_valid_binary_data_header() {
        let mut frame = Vec::from(encode_binary_data_header(0x0123_4567_89ab_cdef, 42));
        frame.extend_from_slice(&[0u8; BINARY_DATA_MIN_CIPHERTEXT_BYTES]);
        assert!(is_binary_relay_frame(&frame));
        let parsed = parse_binary_data_header(&frame).expect("valid header");
        assert_eq!(parsed.magic, BINARY_DATA_MAGIC);
        assert_eq!(parsed.opcode, BINARY_DATA_OPCODE_RELAY);
        assert_eq!(parsed.session_epoch_tag, 0x0123_4567_89ab_cdef);
        assert_eq!(parsed.seq, 42);
    }

    #[test]
    fn rejects_arbitrary_or_truncated_binary_frames() {
        assert!(!is_binary_relay_frame(&[1, 2, 3]));
        assert!(!is_binary_relay_frame(&[BINARY_DATA_MAGIC, BINARY_DATA_OPCODE_RELAY]));
        let mut zero_seq = Vec::from(encode_binary_data_header(99, 0));
        zero_seq.extend_from_slice(&[0u8; BINARY_DATA_MIN_CIPHERTEXT_BYTES]);
        assert!(parse_binary_data_header(&zero_seq).is_none());
    }
}
