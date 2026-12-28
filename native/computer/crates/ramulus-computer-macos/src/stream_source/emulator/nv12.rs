// SPDX-License-Identifier: MIT
//! Convert the live emulator surface directly into pooled Core Video NV12 planes.
use super::{Surface, HEADER};
use anyhow::{ensure, Context, Result};
use screencapturekit::CVPixelBuffer;
use std::ffi::c_void;

pub(super) const FORMAT: u32 = u32::from_be_bytes(*b"420v");

// Accelerate/vImage_Types.h. vImage_Buffer always contains a mutable data
// pointer, even for the read-only source of a conversion.
#[repr(C)]
struct Buffer {
    data: *mut u8,
    height: usize,
    width: usize,
    row_bytes: usize,
}

// vImage_ARGBToYpCbCr has opaque storage and requires 16-byte alignment.
#[repr(C, align(16))]
pub(super) struct Converter([u8; 128]);

#[link(name = "Accelerate", kind = "framework")]
extern "C" {
    static kvImage_ARGBToYpCbCrMatrix_ITU_R_709_2: *const c_void;
    fn vImageConvert_ARGBToYpCbCr_GenerateConversion(
        matrix: *const c_void,
        range: *const i32,
        info: *mut Converter,
        source: u32,
        destination: u32,
        flags: u32,
    ) -> isize;
    fn vImageConvert_ARGB8888To420Yp8_CbCr8(
        source: *const Buffer,
        luma: *const Buffer,
        chroma: *const Buffer,
        info: *const Converter,
        permutation: *const u8,
        flags: u32,
    ) -> isize;
}

impl Converter {
    pub(super) fn new() -> Result<Self> {
        const ARGB_8888: u32 = 0;
        const YP8_CBCR8_420: u32 = 4;
        // vImage_YpCbCrPixelRange: biases, range maxima, then upper/lower
        // clamps per component. Match 420v and the encoder's BT.709 VUI.
        const RANGE: [i32; 8] = [16, 128, 235, 240, 235, 16, 240, 16];
        let mut converter = Self([0; 128]);
        // SAFETY: the system matrix and range are immutable. vImage writes
        // only the aligned conversion descriptor, which we reuse per stream.
        let status = unsafe {
            vImageConvert_ARGBToYpCbCr_GenerateConversion(
                kvImage_ARGBToYpCbCrMatrix_ITU_R_709_2,
                RANGE.as_ptr(),
                &mut converter,
                ARGB_8888,
                YP8_CBCR8_420,
                0,
            )
        };
        ensure!(status == 0, "vImage conversion setup failed ({status})");
        Ok(converter)
    }

    pub(super) fn convert(&self, source: &Surface, pixel: &CVPixelBuffer, allow_tiling: bool) -> Result<()> {
        ensure!(pixel.pixel_format() == FORMAT);
        let mut lock = pixel.lock_read_write().map_err(|_| anyhow::anyhow!("pixel lock"))?;
        ensure!(lock.plane_count() == 2);
        let mut plane = |index: usize, scale: usize| -> Result<Buffer> {
            let width = lock.width_of_plane(index);
            let height = lock.height_of_plane(index);
            let row_bytes = lock.bytes_per_row_of_plane(index);
            ensure!(width == source.width / scale && height == source.height / scale);
            // One Y byte per pixel, two interleaved CbCr bytes per 2x2 block.
            ensure!(row_bytes >= source.width);
            Ok(Buffer {
                data: lock.base_address_of_plane_mut(index).context("missing NV12 plane")?,
                height,
                width,
                row_bytes,
            })
        };
        let luma = plane(0, 1)?;
        let chroma = plane(1, 2)?;
        // kvImageNoFlags permits vImage to choose its own CPU parallelism.
        const DO_NOT_TILE: u32 = 16;
        let flags = if allow_tiling { 0 } else { DO_NOT_TILE };
        const BGRA_TO_ARGB: [u8; 4] = [3, 2, 1, 0];
        // SAFETY: Surface owns the read-only mapping with validated even
        // dimensions and tightly packed BGRA after the header. The two
        // destination planes stay locked until the synchronous conversion
        // returns. The caller rechecks the publication before encoding.
        let status = unsafe {
            let bgra = Buffer {
                data: source.base.add(HEADER),
                width: source.width,
                height: source.height,
                row_bytes: source.width * 4,
            };
            vImageConvert_ARGB8888To420Yp8_CbCr8(&bgra, &luma, &chroma, self, BGRA_TO_ARGB.as_ptr(), flags)
        };
        ensure!(status == 0, "vImage conversion failed ({status})");
        Ok(())
    }
}
