//! Boxes, points and the shapes a layout takes in and gives back.
use indexmap::IndexMap;
use serde::ser::SerializeSeq;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Pt {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SpecNode {
    pub id: String,
    pub w: f64,
    pub h: f64,
    /// A compound node: its members are laid out inside it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<SpecNode>>,
}

impl SpecNode {
    pub fn kids(&self) -> &[SpecNode] {
        self.children.as_deref().unwrap_or_default()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SpecLabel {
    pub w: f64,
    pub h: f64,
    /// Lets the lines of one card that say the same share one label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SpecEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<SpecLabel>,
}

/// An orthogonal polyline from the source to the target, with the label box when the edge has one.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EdgeRoute {
    pub points: Vec<Pt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<Rect>,
}

/// Both maps keep the order of the TypeScript `Map`s; in JSON they are lists of `[id, value]`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LayoutResult {
    /// For a member of a compound node relative to its container, else absolute.
    #[serde(serialize_with = "pairs", deserialize_with = "from_pairs")]
    pub nodes: IndexMap<String, Rect>,
    #[serde(serialize_with = "pairs", deserialize_with = "from_pairs")]
    pub edges: IndexMap<String, EdgeRoute>,
}

pub(crate) fn pairs<S: Serializer, V: Serialize>(map: &IndexMap<String, V>, s: S) -> Result<S::Ok, S::Error> {
    let mut seq = s.serialize_seq(Some(map.len()))?;
    for entry in map {
        seq.serialize_element(&entry)?;
    }
    seq.end()
}

pub(crate) fn from_pairs<'de, D: Deserializer<'de>, V: Deserialize<'de>>(d: D) -> Result<IndexMap<String, V>, D::Error> {
    Ok(Vec::<(String, V)>::deserialize(d)?.into_iter().collect())
}
