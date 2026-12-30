//! `raster.*`: pictures. PNG bytes come and go in the body.
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use gora_canvas::raster::{decode_png, diff_rasters, encode_png, thumbnail};
use serde::Deserialize;
use serde_json::{Value, json};

/// The defaults of the TypeScript functions.
const THUMBNAIL_MAX: u32 = 320;
const DIFF_THRESHOLD: f64 = 0.1;

pub struct Raster;

#[derive(Deserialize)]
struct Thumbnail {
    max: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Diff {
    /// The body is the first picture (this many bytes) followed by the second.
    a_len: usize,
    threshold: Option<f64>,
}

#[derive(Deserialize)]
struct Crop {
    top: f64,
    height: f64,
}

fn bad_image(e: impl std::fmt::Display) -> anyhow::Error {
    fail("BAD_IMAGE", e.to_string())
}

impl Service for Raster {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        matches!(method, "decode" | "thumbnail" | "diff" | "crop").then(|| Lane::Heavy.into())
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        let body = request.body.as_slice();
        match request.method.as_str() {
            // the body of the reply is RGBA
            "decode" => {
                let r = decode_png(body).map_err(bad_image)?;
                Ok(Reply::new(json!({ "width": r.width, "height": r.height }), r.data))
            }
            "thumbnail" => {
                let p: Thumbnail = params(&request.params)?;
                let full = decode_png(body).map_err(bad_image)?;
                let small = thumbnail(&full, p.max.unwrap_or(THUMBNAIL_MAX)).map_err(bad_image)?;
                let size = json!({ "width": small.width, "height": small.height });
                Ok(Reply::new(size, encode_png(&small).map_err(bad_image)?))
            }
            // the body of the reply is the picture of the differences
            "diff" => {
                let p: Diff = params(&request.params)?;
                let (a, b) = body.split_at_checked(p.a_len).ok_or_else(|| fail("BAD_REQUEST", "aLen is past the end of the body"))?;
                let (a, b) = (decode_png(a).map_err(bad_image)?, decode_png(b).map_err(bad_image)?);
                let d = diff_rasters(&a, &b, p.threshold.unwrap_or(DIFF_THRESHOLD)).map_err(bad_image)?;
                let value = json!({ "match": d.matched, "sizeMismatch": d.size_mismatch, "width": d.width, "height": d.height });
                Ok(Reply::new(value, encode_png(&d.diff).map_err(bad_image)?))
            }
            "crop" => {
                let p: Crop = params(&request.params)?;
                let png = gora_files::png::crop_png_rows(body, p.top, p.height).ok_or_else(|| bad_image("the picture cannot be cropped"))?;
                Ok(Reply::new(Value::Null, png))
            }
            other => Err(no_method(other)),
        }
    }
}
