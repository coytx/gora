//! JSON in, JSON out: one entry point per builder, the same shapes the TypeScript functions take and give, written the
//! way `JSON.stringify` writes them. [`call`] picks one by name. `Map`s with a meaningful order are `[id, value]` lists.
//! `locale` is the language the names are ordered in; translated strings come in as data.
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::canvas::{self, CanvasModel, Entry};
use crate::flow::{self, FlowOptions, Step, Templates};
use crate::geom::{self, LayoutResult, Rect, SpecEdge, SpecNode};
use crate::graph::{self, GraphEdge, GraphNode, Link, Placing};
use crate::grid::{self, GridNode};
use crate::model::er::{self, ErModel};
use crate::model::map::{self, MapGraph, MapOptions, MapWire};
use crate::model::units::{self, Unit, UnitLink};
use crate::model::{self, Item, filter};
use crate::route::{self, RouteOptions, RouteRequest};
use crate::sequence::{self, Actor, SeqItem};
use crate::{Collation, Error, check, layout};

fn read<T: DeserializeOwned>(input: &str) -> Result<T, Error> {
    Ok(serde_json::from_str(&whole_pairs(input))?)
}

/// A string cut in the middle of a character pair (`slice` does that) arrives as half a pair, which Rust text cannot
/// hold: it reads as U+FFFD instead of failing the whole call.
fn whole_pairs(input: &str) -> Cow<'_, str> {
    if !input.contains("\\ud") && !input.contains("\\uD") {
        return Cow::Borrowed(input);
    }
    let surrogate = |at: usize| -> Option<u16> {
        let hex = input.get(at..at + 6)?.strip_prefix("\\u")?;
        u16::from_str_radix(hex, 16).ok().filter(|u| (0xd800..=0xdfff).contains(u))
    };
    let bytes = input.as_bytes();
    let mut out = String::new();
    let (mut at, mut copied) = (0, 0);
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        match surrogate(at) {
            Some(high) if high < 0xdc00 && surrogate(at + 6).is_some_and(|low| low >= 0xdc00) => at += 12,
            Some(_) => {
                out.push_str(&input[copied..at]);
                out.push_str("\\ufffd");
                at += 6;
                copied = at;
            }
            None => at += 2,
        }
    }
    out.push_str(&input[copied..]);
    Cow::Owned(out)
}

fn write<T: Serialize>(value: &T) -> Result<String, Error> {
    Ok(gora_jsval::stringify(&serde_json::to_value(value)?))
}

macro_rules! entry {
    ($(#[$doc:meta])* $name:ident { $($field:ident : $type:ty),* $(,)? } $body:expr) => {
        $(#[$doc])*
        pub fn $name(input: &str) -> Result<String, Error> {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct In { $($field: $type),* }
            let In { $($field),* } = read(input)?;
            $body
        }
    };
}

/// The items a builder reads next to the objects they came as, so that what is handed back is the caller's own.
fn items_of(raw: &[Value]) -> Result<Vec<Item>, Error> {
    raw.iter().map(|v| Ok(Item::deserialize(v)?)).collect()
}

fn pick<'a>(raw: &'a [Value], indexes: &[usize]) -> Vec<&'a Value> {
    indexes.iter().filter_map(|&i| raw.get(i)).collect()
}

/// The picked objects written as one array, without copying them first.
fn write_picked(raw: &[Value], indexes: &[usize]) -> String {
    let mut out = String::from("[");
    for (n, value) in pick(raw, indexes).into_iter().enumerate() {
        if n > 0 {
            out.push(',');
        }
        out.push_str(&gora_jsval::stringify(value));
    }
    out.push(']');
    out
}

fn set(list: Vec<String>) -> HashSet<String> {
    list.into_iter().collect()
}

// ---- canvas ----

entry!(layout_structure { nodes: Vec<SpecNode>, edges: Vec<SpecEdge>, aspect: Option<f64> }
    write(&layout::layout_structure(&nodes, &edges, aspect)?));

entry!(absolute_rects { nodes: Vec<SpecNode>, result: LayoutResult } {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Out<'a> {
        #[serde(serialize_with = "geom::pairs")]
        rects: &'a IndexMap<String, Rect>,
        #[serde(serialize_with = "geom::pairs")]
        parent_of: &'a IndexMap<String, String>,
        containers: &'a IndexSet<String>,
    }
    let a = layout::absolute_rects(&nodes, &result);
    write(&Out { rects: &a.rects, parent_of: &a.parent_of, containers: &a.containers })
});

entry!(layout_grid { nodes: Vec<GridNode>, width: f64, height: f64 }
    write(&grid::layout_grid(&nodes, width, height)));

entry!(route_around { rects: Vec<(String, Rect)>, containers: Vec<String>, requests: Vec<RouteRequest>, options: RouteOptions } {
    let rects = rects.into_iter().collect();
    let containers = containers.into_iter().collect();
    let routes = route::route_around(&rects, &containers, &requests, options)?;
    write(&routes.into_iter().collect::<Vec<_>>())
});

entry!(label_lines { text: String } write(&layout::label_lines(&text)));

entry!(
    /// `widths` are the measured widths of the lines that [`label_lines`] gives; an unmeasured line is estimated.
    label_box { text: String, widths: Option<HashMap<String, f64>> }
    write(&layout::label_box(&text, |line| widths.as_ref().and_then(|w| w.get(line).copied()))));

entry!(check_layout { nodes: Vec<SpecNode>, edges: Vec<SpecEdge>, result: LayoutResult }
    write(&check::check_layout(&nodes, &edges, &result)));

fn borrowed(order: &Option<Vec<String>>) -> Option<Vec<&str>> {
    order.as_ref().map(|o| o.iter().map(String::as_str).collect())
}

entry!(bundle_edges { nodes: Vec<GraphNode>, edges: Vec<GraphEdge>, order: Option<Vec<String>> }
    write(&graph::bundle_edges(&nodes, &edges, borrowed(&order).as_deref())));

entry!(lines_of {
    nodes: Vec<GraphNode>, edges: Vec<GraphEdge>, starts: Vec<String>, max: Option<usize>, order: Option<Vec<String>>,
} write(&graph::lines_of(&nodes, &edges, &starts, max.unwrap_or(graph::MAX_CARD_LINES), borrowed(&order).as_deref())?));

entry!(
    /// `placing` answers for every node what the TypeScript asked its `bandOf`, `rankOf`, `labelOf` and `sizeOf`.
    grid_spec_of { nodes: Vec<GraphNode>, placing: HashMap<String, Placing>, size: (f64, f64), locale: Option<String> } {
    let collation = Collation::new(locale.as_deref())?;
    let refs: Vec<&GraphNode> = nodes.iter().collect();
    let placing = |n: &GraphNode| placing.get(&n.id).cloned().unwrap_or_default();
    write(&graph::grid_spec_of(&refs, placing, size, &collation)?)
});

entry!(focus_starts { nodes: Vec<GraphNode>, id: String } write(&graph::focus_starts(&nodes, &id)?));

entry!(focus_closure { edges: Vec<Link>, starts: Vec<String> } write(&graph::focus_closure(&edges, &starts)));

entry!(fold_canvas { model: CanvasModel, open: Vec<String> } write(&canvas::fold_canvas(&model, &set(open))));

entry!(entries_of { model: CanvasModel } {
    let list: Vec<Value> = canvas::entries_of(&model)
        .iter()
        .map(|e| json!({ "kind": if matches!(e, Entry::Group(_)) { "group" } else { "node" }, "id": e.id() }))
        .collect();
    write(&list)
});

// ---- request flow and process diagrams ----

entry!(flow_layout { steps: Vec<Step>, strings: Templates, expanded: Option<Vec<String>>, collapsed: Option<Vec<String>> } {
    let opts = FlowOptions { expanded: set(expanded.unwrap_or_default()), collapsed: set(collapsed.unwrap_or_default()) };
    write(&flow::layout_flow(&steps, &strings, &opts))
});

entry!(flatten_flow { steps: Vec<Step>, strings: Templates } write(&flow::flatten_flow(&steps, &strings)));

entry!(sequence_layout { actors: Vec<Actor>, items: Vec<SeqItem>, width: f64 }
    write(&sequence::layout_sequence(&actors, &items, width)));

// ---- the map ----

entry!(build_map_graph {
    map: Option<MapWire>, items: Vec<Item>, expanded: Vec<String>, via_modules: Option<bool>, units: Option<Vec<Unit>>,
} {
    let opts = MapOptions { via_modules: via_modules == Some(true), units: units.as_deref().unwrap_or_default() };
    write(&map::build_map_graph(map.as_ref(), &items, &set(expanded), opts))
});

entry!(initial_expanded { map: Option<MapWire>, items: Vec<Item>, via_modules: Option<bool>, units: Option<Vec<Unit>> } {
    let opts = MapOptions { via_modules: via_modules == Some(true), units: units.as_deref().unwrap_or_default() };
    write(&map::initial_expanded(map.as_ref(), &items, opts))
});

entry!(process_starts { graph: MapGraph, endpoint_keys: Vec<String> }
    write(&map::process_starts(&graph, &endpoint_keys)));

entry!(map_bundle_edges { graph: MapGraph } write(&map::map_bundle_edges(&graph)));

entry!(map_lines_of { graph: MapGraph, starts: Vec<String>, max: Option<usize> }
    write(&map::map_lines_of(&graph, &starts, max)?));

entry!(map_grid_spec { graph: MapGraph, size: (f64, f64), locale: Option<String> }
    write(&map::map_grid_spec(&graph, size, &Collation::new(locale.as_deref())?)?));

// ---- the data view ----

entry!(build_er_model { items: Vec<Item>, search: Option<String> }
    write(&er::build_er_model(&items, search.as_deref().unwrap_or_default())));

entry!(related_tables { model: ErModel, key: String } write(&er::related_tables(&model, &key)));

entry!(group_tables { model: ErModel, items: Vec<Item>, labels: HashMap<String, String>, locale: Option<String> }
    write(&er::group_tables(&model, &items, &labels, &Collation::new(locale.as_deref())?)));

entry!(shown_edges { model: ErModel, group_of: HashMap<String, String>, open: Vec<String> }
    write(&er::shown_edges(&model, &group_of, &set(open))));

// ---- services ----

entry!(active_units { units: Vec<Value> } write(&units::active_units(&units)));

entry!(selected_units { units: Vec<Unit>, selection: Vec<String> } write(&units::selected_units(&units, &selection)));

entry!(group_by_unit { items: Vec<Value>, units: Vec<Value> } {
    let read_units: Vec<Unit> = units.iter().map(|u| Ok::<_, Error>(Unit::deserialize(u)?)).collect::<Result<_, _>>()?;
    let sections: Vec<Value> = units::group_by_unit(&items_of(&items)?, &read_units)
        .iter()
        .map(|s| json!({ "unit": s.unit.and_then(|u| units.get(u)), "items": pick(&items, &s.items) }))
        .collect();
    write(&sections)
});

entry!(cross_unit_links { units: Vec<Unit>, items: Vec<Item> } write(&units::cross_unit_links(&units, &items)));

entry!(unit_link_lines { unit: String, units: Vec<Unit>, links: Vec<UnitLink> }
    write(&units::unit_link_lines(&unit, &units, &links)));

entry!(unit_of_path { path: String, units: Vec<Unit> } write(&units::unit_of_path(&path, &units)));

entry!(picker_rows { units: Vec<Value> } {
    let read_units: Vec<Unit> = units.iter().map(|u| Ok::<_, Error>(Unit::deserialize(u)?)).collect::<Result<_, _>>()?;
    let rows: Vec<Value> = units::picker_rows(&read_units)
        .into_iter()
        .map(|r| json!({ "unit": units.get(r.unit), "label": r.label }))
        .collect();
    write(&rows)
});

// ---- filters ----

entry!(filters_active { state: filter::FilterState } write(&filter::filters_active(&state)));

entry!(is_default_filter { state: filter::FilterState } write(&filter::is_default_filter(&state)));

entry!(unit_scope { items: Vec<Item>, units: Vec<String> } write(&filter::unit_scope(&items, &units)));

entry!(apply_filters { items: Vec<Value>, state: filter::FilterState }
    Ok(write_picked(&items, &filter::apply_filters(&items_of(&items)?, &state))));

entry!(sort_by_attention { items: Vec<Value> } {
    let mut order: Vec<usize> = (0..items.len()).collect();
    filter::sort_by_attention(&items_of(&items)?, &mut order);
    Ok(write_picked(&items, &order))
});

entry!(path_prefix { items: Vec<Item> } write(&filter::path_prefix(&items)));

entry!(group_by_resource { items: Vec<Value>, other_label: String } {
    let groups: Vec<Value> = filter::group_by_resource(&items_of(&items)?, &other_label)
        .into_iter()
        .map(|g| json!({ "key": g.key, "label": g.label, "items": pick(&items, &g.items) }))
        .collect();
    write(&groups)
});

entry!(count_by_owner_status { items: Vec<Item> } write(&filter::count_by_owner_status(&items)));

entry!(count_by_status { items: Vec<Item> } write(&filter::count_by_status(&items)));

entry!(is_static_file_route { item: Item } write(&model::is_static_file_route(&item)));

entry!(parse_filter_state { raw: Option<String> } write(&filter::parse_filter_state(raw.as_deref())));

entry!(parse_view_mode { current: Option<String>, legacy: Option<String> }
    write(&filter::parse_view_mode(current.as_deref(), legacy.as_deref())));

entry!(home_mode { items: Vec<Item>, phone: bool } write(&filter::home_mode(&items, phone)));

pub type Builder = fn(&str) -> Result<String, Error>;

macro_rules! table {
    ($($name:ident),* $(,)?) => { &[$((stringify!($name), $name as Builder)),*] };
}

/// Every entry point by name.
pub const BUILDERS: &[(&str, Builder)] = table![
    layout_structure, absolute_rects, layout_grid, route_around, label_lines, label_box, check_layout, bundle_edges,
    lines_of, grid_spec_of, focus_starts, focus_closure, fold_canvas, entries_of, flow_layout, flatten_flow,
    sequence_layout, build_map_graph, initial_expanded, process_starts, map_bundle_edges, map_lines_of, map_grid_spec,
    build_er_model, related_tables, group_tables, shown_edges, active_units, selected_units, group_by_unit,
    cross_unit_links, unit_link_lines, unit_of_path, picker_rows, filters_active, is_default_filter, unit_scope,
    apply_filters, sort_by_attention, path_prefix, group_by_resource, count_by_owner_status, count_by_status,
    is_static_file_route, parse_filter_state, parse_view_mode, home_mode,
];

pub fn call(op: &str, input: &str) -> Result<String, Error> {
    let builder = BUILDERS.iter().find(|(name, _)| *name == op).ok_or(Error::Invalid("no such builder"))?;
    builder.1(input)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn half_a_pair_does_not_fail_the_call() {
        for (input, text) in [
            (r#"{"text":"a\ud83d"}"#, "a\u{fffd}"),
            (r#"{"text":"\ude42b"}"#, "\u{fffd}b"),
            (r#"{"text":"\ud83d\ude42 \\ud83d"}"#, "\u{1f642} \\ud83d"),
            (r#"{"text":"\ud83d\ud83d\ude42"}"#, "\u{fffd}\u{1f642}"),
        ] {
            #[derive(Deserialize)]
            struct In {
                text: String,
            }
            assert_eq!(read::<In>(input).unwrap().text, text, "{input}");
        }
    }
}
