//! The plan of the product, what stands between a board and the owner's eyes, `set status` and the claims of boards.
use super::edit::str_of;
use super::{Fail, Runner, claim_key_of, iso};
use gora_canvas::kit::is_kit_id;
use gora_canvas::plan::{PLAN_TEMPLATE, merge_plan, plan_gate, plan_of};
use gora_canvas::qa::{nodes_rev, qa_rev, review_gate};
use gora_canvas::uikit::{component_revs, is_ui_kit_board};
use gora_canvas::{Board, BoardStatus, NodeType, Seen, js};
use gora_jsval::js_take;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::Arc;

/// `DESIGN_LIMITS.claimTtlMs` in hours.
const HOLD_HOURS: u8 = 6;

impl Runner<'_> {
    pub(super) fn plan_call(&mut self, c: &Map<String, Value>) {
        let old = self.plan.clone();
        if !c.contains_key("plan") && !c.contains_key("props") {
            let shown = old.map_or_else(|| json!({ "none": true, "write": PLAN_TEMPLATE }), |p| p.to_value());
            self.reads.insert("plan".into(), shown);
            return;
        }
        let input = c.get("plan").filter(|v| !v.is_null()).or_else(|| c.get("props")).unwrap_or(&Value::Null);
        let (plan, problems) = merge_plan(input, old.as_ref());
        if !problems.is_empty() {
            for p in problems {
                self.err(format!("plan: {p}"));
            }
            if let Some(last) = self.problems.last_mut() {
                last.insert("hint".into(), PLAN_TEMPLATE.into());
            }
            return;
        }
        let people: Vec<&str> = plan.people.iter().map(|p| p.who.as_str()).collect();
        let screens: Vec<String> = plan.screens.iter().map(|s| format!("{}: {} blocks", if s.name.is_empty() { &s.screen } else { &s.name }, s.blocks.len())).collect();
        let sizes: Vec<&str> = plan.sizes.iter().map(|s| s.as_str()).collect();
        let shown = json!({ "saved": true, "people": people, "places": plan.places, "screens": screens, "sizes": sizes });
        self.reads.insert("plan".into(), shown);
        self.plan = Some(plan);
        self.plan_changed = true;
    }

    /// A new screen is drawn for somebody: the plan has to know it.
    pub(super) fn planned(&mut self, screen: Option<&str>, name: &str, line: Option<usize>) {
        if !self.gated() {
            return;
        }
        let problem = match &self.plan {
            None => ("draw: before the first screen say who it is for: there is no plan of this product yet".to_string(), Some(PLAN_TEMPLATE.to_string())),
            Some(plan) => {
                if plan_of(plan, screen, Some(name)).is_some() {
                    return;
                }
                let known: Vec<String> = plan.screens.iter().map(|s| format!("{} screen={}", if s.name.is_empty() { "?" } else { &s.name }, s.screen)).collect();
                let known = if known.is_empty() { "none yet".to_string() } else { known.join(", ") };
                let hint = format!("one of its screens ({known}), or add it: plan {{plan:{{screens:[{{screen, name, seconds5, action, blocks:[{{name, why}}], cut}}]}}}}");
                (format!("draw: the plan says nothing about {}", screen.unwrap_or(name)), Some(hint))
            }
        };
        self.err_at(problem.0, problem.1.as_deref(), line);
    }

    /// Everything that stands between this board and the owner's eyes: the reasons, none when it may go to review.
    pub(super) fn gate(&mut self, board: &Arc<Board>) -> Vec<String> {
        let mut reasons = review_gate(board).reasons;
        if !self.gated() || is_ui_kit_board(board) {
            return reasons;
        }
        let users = self.work.user_boards();
        reasons.extend(plan_gate(board, users.iter().map(|b| b.as_ref()), self.plan.as_ref(), &qa_rev(board)));
        let used: HashSet<&str> = board.nodes.iter().filter(|n| n.node_type == NodeType::Instance).filter_map(|n| n.component_id.as_deref()).filter(|id| !id.is_empty() && !is_kit_id(Some(id))).collect();
        let kit: Vec<&Arc<Board>> = users.iter().filter(|b| is_ui_kit_board(b) && b.nodes.iter().any(|n| used.contains(n.id.as_str()))).collect();
        let unjudged: Vec<&&Arc<Board>> = kit
            .iter()
            .filter(|b| {
                let revs = component_revs(b, |nodes| nodes_rev(nodes.iter().copied()));
                let judged = b.header.qa.as_ref().and_then(|q| q.comps.as_ref()).and_then(|c| c.get(&Seen::Critic));
                revs.iter().any(|(id, rev)| used.contains(id.as_str()) && judged.and_then(|j| j.get(id)) != Some(rev))
            })
            .collect();
        if let Some(first) = unjudged.first() {
            let names = unjudged.iter().take(6).map(|b| b.header.name.as_str()).collect::<Vec<_>>().join(", ");
            reasons.push(format!("the UI kit it is built from has not been judged as it is now ({names}): critic {{board:\"{}\"}} judges the whole kit", first.header.id));
        }
        for b in &kit {
            let Some(critic) = b.header.qa.as_ref().and_then(|q| q.critic.as_ref()) else { continue };
            if critic.blockers > 0.0 && critic.rev == qa_rev(b) {
                reasons.push(format!("the UI kit has a blocker ({}): {}", b.header.name, js_take(&critic.summary, 200)));
                break;
            }
        }
        reasons
    }

    /// `set {board, status:draft|review}`.
    pub(super) fn set_status(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        let reference = str_of(c, "board").or_else(|| str_of(c, "id"));
        let named = reference.filter(|r| !r.is_empty());
        let board = named.and_then(|r| self.work.find_board(r).or_else(|| self.work.board_of_node(r)).cloned());
        let Some(board) = board else {
            let what = named.map_or_else(|| "give board".to_string(), |r| format!("no board {r}"));
            self.err_hint(format!("set status: {what}"), "get lists the boards");
            return Ok(());
        };
        let status = c.get("status").map(js::string).unwrap_or_default();
        let status = match status.as_str() {
            "approved" => {
                self.err_hint("set status: approved is the owner's mark: the owner approves a screen in the editor", "set status=review when it is ready for the owner");
                return Ok(());
            }
            "draft" => BoardStatus::Draft,
            "review" => BoardStatus::Review,
            other => {
                self.err(format!("set status: {other} is not draft or review"));
                return Ok(());
            }
        };
        let name = board.header.name.clone();
        if status == BoardStatus::Review {
            let reasons = self.gate(&board);
            if !reasons.is_empty() {
                self.err_hint(format!("set status=review refused for {name} ({}): {}", board.header.id, reasons.join("; ")), "check {board}, then shot {board} (both themes) and look at the pictures, critic {board}, then set status again");
                return Ok(());
            }
        }
        if board.header.status == Some(status) {
            self.warn(format!("set status: {name} is already {}", status.as_str()));
            return Ok(());
        }
        let mut next = Board::clone(&board);
        next.header.status = Some(status);
        let id = next.header.id.clone();
        self.work.replace(next);
        self.reads.insert("status".into(), json!({ "board": id, "status": status.as_str() }));
        Ok(())
    }

    pub(super) fn claim(&mut self, c: &Map<String, Value>, take: bool) {
        let mut refs: Vec<String> = c.get("ids").and_then(Value::as_array).map(|a| a.iter().map(js::string).collect()).unwrap_or_default();
        refs.extend(str_of(c, "board").map(str::to_string));
        refs.extend(str_of(c, "id").map(str::to_string));
        let ids: Vec<String> = refs.iter().filter_map(|r| self.work.find_board(r).or_else(|| self.work.board_of_node(r))).map(|b| b.header.id.clone()).collect();
        let (project, me, now) = (self.info.project_id.clone(), self.context.chat_id.clone(), self.now());
        if !take && refs.is_empty() {
            let released = self.host.release_screens(&project, &me, None, now);
            self.reads.insert("released".into(), released.into());
            return;
        }
        if ids.is_empty() {
            let what = if take { "claim" } else { "release" };
            self.err_hint(format!("{what}: give board ids"), "get lists the boards");
            return;
        }
        let keys: Vec<String> = ids.iter().map(|id| claim_key_of(id)).collect();
        if take {
            let done = self.host.claim_screens(&project, &me, &keys, now);
            if done.claimed.is_empty() && done.rejected.is_empty() {
                self.err_hint("claim: the claims of other agents cannot be read right now".to_string(), "try again in a moment");
            }
            for x in done.rejected {
                self.err(format!("{} is held by another agent until {}", x.key, iso(x.until)));
            }
            self.reads.insert("claimed".into(), done.claimed.into());
            self.reads.insert("holdsHours".into(), HOLD_HOURS.into());
        } else {
            let released = self.host.release_screens(&project, &me, Some(&keys), now);
            self.reads.insert("released".into(), released.into());
        }
    }
}
