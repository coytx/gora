//! `variables.json`: colour, number, string and boolean variables with modes.
use super::color::color;
use super::enums::VariableType;
use crate::schema::{Cx, Fields, array, boolean, num, record, text, union};
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub enum VarValue {
    Str(String),
    Num(f64),
    Bool(bool),
}

impl VarValue {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            VarValue::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_num(&self) -> Option<f64> {
        match self {
            VarValue::Num(n) => Some(*n),
            _ => None,
        }
    }

    /// `z.union([Color, Num, z.string().max(2000), z.boolean()])`: a colour is normalised, a numeric string becomes a number.
    pub(crate) fn parse(v: &Value, cx: &mut Cx) -> Option<VarValue> {
        union(v, cx, &[
            |v, cx| color(v, cx).map(VarValue::Str),
            |v, cx| num(v, cx).map(VarValue::Num),
            |v, cx| text::<2000>(v, cx).map(VarValue::Str),
            |v, cx| boolean(v, cx).map(VarValue::Bool),
        ])
    }
}

impl WriteJson for VarValue {
    fn write(&self, out: &mut String) {
        match self {
            VarValue::Str(s) => s.write(out),
            VarValue::Num(n) => n.write_nested(out),
            VarValue::Bool(b) => b.write(out),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct VariableDef {
    pub id: String,
    pub name: String,
    pub var_type: VariableType,
    /// mode id to value.
    pub values: IndexMap<String, VarValue>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct VariableMode {
    pub mode_id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct VariableCollection {
    pub id: String,
    pub name: String,
    pub modes: Vec<VariableMode>,
    pub default_mode_id: String,
    pub variables: Vec<VariableDef>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct VariablesFile {
    pub collections: Vec<VariableCollection>,
}

impl VariableDef {
    fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
        let mut f = Fields::new(v, cx)?;
        let id = f.req(cx, "id", text::<120>);
        let name = f.req(cx, "name", text::<400>);
        let var_type = f.req(cx, "type", VariableType::parse);
        let values = f.req(cx, "values", |v, cx| record(v, cx, VarValue::parse));
        f.ok.then_some(())?;
        Some(VariableDef { id: id?, name: name?, var_type: var_type?, values: values? })
    }
}

impl VariableMode {
    fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
        let mut f = Fields::new(v, cx)?;
        let mode_id = f.req(cx, "modeId", text::<120>);
        let name = f.req(cx, "name", text::<400>);
        f.ok.then_some(())?;
        Some(VariableMode { mode_id: mode_id?, name: name? })
    }
}

impl VariableCollection {
    fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
        let mut f = Fields::new(v, cx)?;
        let id = f.req(cx, "id", text::<120>);
        let name = f.req(cx, "name", text::<400>);
        let modes = f.req(cx, "modes", |v, cx| array(v, cx, VariableMode::parse));
        let default_mode_id = f.req(cx, "defaultModeId", text::<120>);
        let variables = f.req(cx, "variables", |v, cx| array(v, cx, VariableDef::parse));
        f.ok.then_some(())?;
        Some(VariableCollection { id: id?, name: name?, modes: modes?, default_mode_id: default_mode_id?, variables: variables? })
    }
}

impl VariablesFile {
    pub(crate) fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
        let mut f = Fields::new(v, cx)?;
        let collections = f.req(cx, "collections", |v, cx| array(v, cx, VariableCollection::parse));
        f.ok.then_some(())?;
        Some(VariablesFile { collections: collections? })
    }
}

impl WriteJson for VariableDef {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("id", &self.id).field("name", &self.name).field("type", &self.var_type).field("values", &self.values);
        o.end();
    }
}

impl WriteJson for VariableMode {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("modeId", &self.mode_id).field("name", &self.name);
        o.end();
    }
}

impl WriteJson for VariableCollection {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("id", &self.id).field("name", &self.name).field("modes", &self.modes).field("defaultModeId", &self.default_mode_id).field("variables", &self.variables);
        o.end();
    }
}

impl WriteJson for VariablesFile {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("collections", &self.collections);
        o.end();
    }
}
