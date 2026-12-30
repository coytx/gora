//! The linear part of a node's own transform: `rotation` (degrees, counter-clockwise, about the node's top-left) and an optional `flip`
//! of its own axes. Matrices are `[a, b, c, d]` with x' = a x + c y, y' = b x + d y (the CSS `matrix(a, b, c, d, 0, 0)`).
use crate::jsmath;
use crate::model::Flip;
use serde_json::Value;
use std::f64::consts::PI;

pub type Lin = [f64; 4];
/// `[[a, c, tx], [b, d, ty]]`: Figma's relativeTransform.
pub type Affine = [[f64; 3]; 2];

pub const IDENTITY: Lin = [1.0, 0.0, 0.0, 1.0];

/// `R(rotation) * F(flip)`: the flip is applied first (in the node's own axes), then the turn.
pub fn lin_of(rotation: Option<f64>, flip: Option<Flip>) -> Lin {
    let rot = rotation.unwrap_or(0.0);
    if (rot == 0.0 || rot.is_nan()) && flip.is_none() {
        return IDENTITY;
    }
    let t = (-rot * PI) / 180.0;
    let (c, s) = (jsmath::cos(t), jsmath::sin(t));
    let fx = if flip == Some(Flip::X) { -1.0 } else { 1.0 };
    let fy = if flip == Some(Flip::Y) { -1.0 } else { 1.0 };
    [c * fx, s * fx, -s * fy, c * fy]
}

pub fn mul_lin(p: Lin, q: Lin) -> Lin {
    [p[0] * q[0] + p[2] * q[1], p[1] * q[0] + p[3] * q[1], p[0] * q[2] + p[2] * q[3], p[1] * q[2] + p[3] * q[3]]
}

pub fn inv_lin(m: Lin) -> Lin {
    let det = m[0] * m[3] - m[1] * m[2];
    if det.abs() < 1e-12 {
        return IDENTITY;
    }
    [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det]
}

pub fn apply_lin(m: Lin, x: f64, y: f64) -> (f64, f64) {
    (m[0] * x + m[2] * y, m[1] * x + m[3] * y)
}

pub fn is_identity(m: Lin) -> bool {
    (m[0] - 1.0).abs() < 1e-9 && m[1].abs() < 1e-9 && m[2].abs() < 1e-9 && (m[3] - 1.0).abs() < 1e-9
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Decomposed {
    pub x: f64,
    pub y: f64,
    pub rotation: f64,
    pub flip: Option<Flip>,
}

/// Splits a Figma 2x3 transform into x/y, rotation and flip. A negative determinant is a reflection: an axis-aligned one becomes a
/// plain flip of X or Y; a turned one is a flip of Y after a turn.
pub fn decompose_transform(t: Affine) -> Decomposed {
    let [[a, c, x], [b, d, y]] = t;
    let det = a * d - b * c;
    let angle = || (jsmath::atan2(-b, a) * 180.0) / PI;
    if det < 0.0 {
        if b.abs() < 1e-9 && c.abs() < 1e-9 {
            return Decomposed { x, y, rotation: 0.0, flip: Some(if a < 0.0 { Flip::X } else { Flip::Y }) };
        }
        return Decomposed { x, y, rotation: angle(), flip: Some(Flip::Y) };
    }
    Decomposed { x, y, rotation: angle(), flip: None }
}

pub fn to_matrix6(m: Lin, tx: f64, ty: f64) -> [f64; 6] {
    [m[0], m[1], m[2], m[3], tx, ty]
}

/// A Figma `relativeTransform`: 2 rows of 3 finite numbers.
pub fn parse_transform(t: &Value) -> Option<Affine> {
    let rows = t.as_array()?;
    if rows.len() != 2 {
        return None;
    }
    let mut out = [[0.0; 3]; 2];
    for (row, src) in out.iter_mut().zip(rows) {
        let src = src.as_array()?;
        if src.len() != 3 {
            return None;
        }
        for (cell, v) in row.iter_mut().zip(src) {
            *cell = v.as_f64().filter(|n| n.is_finite())?;
        }
    }
    Some(out)
}

/// `p * q` (q first).
pub fn affine_mul(p: Affine, q: Affine) -> Affine {
    let [[a1, c1, e1], [b1, d1, f1]] = p;
    let [[a2, c2, e2], [b2, d2, f2]] = q;
    [[a1 * a2 + c1 * b2, a1 * c2 + c1 * d2, a1 * e2 + c1 * f2 + e1], [b1 * a2 + d1 * b2, b1 * c2 + d1 * d2, b1 * e2 + d1 * f2 + f1]]
}

pub fn affine_inv(t: Affine) -> Affine {
    let [[a, c, e], [b, d, f]] = t;
    let det = a * d - b * c;
    if det.abs() < 1e-12 {
        return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]];
    }
    let (ia, ic, ib, id) = (d / det, -c / det, -b / det, a / det);
    [[ia, ic, -(ia * e + ic * f)], [ib, id, -(ib * e + id * f)]]
}
