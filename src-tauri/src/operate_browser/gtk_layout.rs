//! Wry 0.57 packs Linux children into a GtkBox alongside the main view.
//! Its set_bounds only applies to GtkFixed. Put the page over the shell
//! instead, without affecting the shell's allocation or minimum size.
use super::receive;
use gtk::{prelude::*, Align, Overlay, Widget};
use tauri::{Rect, Webview};

const HOST: &str = "macro-operate-browser";
const SLOT: &str = "macro-operate-page";

async fn update(
    view: &Webview,
    change: impl FnOnce(Widget) -> Option<()> + Send + 'static,
) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let _ = tx.send(change(platform.inner().upcast()));
    })
    .map_err(|error| error.to_string())?;
    receive(rx)
        .await?
        .ok_or_else(|| "Browser container unavailable".into())
}

pub(super) async fn prepare(main: &Webview) -> Result<(), String> {
    update(main, mount).await
}

fn mount(shell: Widget) -> Option<()> {
    let parent = shell.parent()?;
    if parent.is::<Overlay>() && parent.widget_name() == HOST {
        return Some(());
    }
    let container = parent.downcast::<gtk::Box>().ok()?;
    let index = container.child_position(&shell);
    let host = Overlay::new();
    host.set_widget_name(HOST);
    container.remove(&shell);
    container.pack_start(&host, true, true, 0);
    container.reorder_child(&host, index);
    host.add(&shell);
    host.show();
    Some(())
}

pub(super) async fn place(view: &Webview, bounds: Rect) -> Result<(), String> {
    update(view, move |page| position(page, bounds)).await
}

fn position(page: Widget, bounds: Rect) -> Option<()> {
    let parent = page.parent()?;
    let slot = if let Some(container) = parent.downcast_ref::<gtk::Box>() {
        let host = container
            .children()
            .into_iter()
            .find(|child| child.widget_name() == HOST)?
            .downcast::<Overlay>()
            .ok()?;
        container.remove(&page);
        // WebKit's natural width can remain that of the previous window.
        // Allocate the slot independently and let the webview fill it.
        let slot = Overlay::new();
        slot.set_widget_name(SLOT);
        slot.set_halign(Align::Start);
        slot.set_valign(Align::Start);
        slot.add_overlay(&page);
        host.add_overlay(&slot);
        page.bind_property("visible", &slot, "visible")
            .sync_create()
            .build();
        slot.connect_remove(|slot, _| {
            if let Some(owner) = slot.parent().and_then(|p| p.downcast::<Overlay>().ok()) {
                owner.remove(slot);
            }
        });
        slot
    } else if parent.widget_name() == SLOT {
        parent.downcast::<Overlay>().ok()?
    } else {
        return None;
    };
    let scale = f64::from(page.scale_factor());
    let position = bounds.position.to_logical::<i32>(scale);
    let size = bounds.size.to_logical::<i32>(scale);
    slot.set_margin_start(position.x);
    slot.set_margin_top(position.y);
    slot.set_size_request(size.width.max(1), size.height.max(1));
    Some(())
}

#[cfg(test)]
#[test]
#[ignore = "Requires a GTK display, e.g. xvfb-run -a cargo test ... -- --ignored"]
fn pages_overlay_the_shell_without_changing_its_size() {
    use tauri::{LogicalPosition, LogicalSize};
    gtk::init().unwrap();
    let window = gtk::OffscreenWindow::new();
    window.set_default_size(800, 600);
    let container = gtk::Box::new(gtk::Orientation::Vertical, 0);
    window.add(&container);
    let shell: Widget = gtk::DrawingArea::new().upcast();
    container.pack_start(&shell, true, true, 0);
    mount(shell.clone()).unwrap();
    let wide = gtk::Label::new(Some(&"preview ".repeat(120)));
    wide.set_ellipsize(gtk::pango::EllipsizeMode::End);
    let page: Widget = wide.upcast();
    container.pack_start(&page, true, true, 0);
    for (x, y, w, h) in [(360, 140, 400, 300), (20, 50, 610, 485)] {
        let bounds = Rect {
            position: LogicalPosition::new(x, y).into(),
            size: LogicalSize::new(w, h).into(),
        };
        position(page.clone(), bounds).unwrap();
        window.show_all();
        window.check_resize();
        assert_eq!(
            (shell.allocated_width(), shell.allocated_height()),
            (800, 600)
        );
        assert_eq!((page.allocated_width(), page.allocated_height()), (w, h));
        assert_eq!(page.translate_coordinates(&shell, 0, 0), Some((x, y)));
        page.hide();
        let slot = page.parent().unwrap().downcast::<Overlay>().unwrap();
        assert!(!slot.is_visible());
        slot.remove(&page);
        assert!(slot.parent().is_none());
        container.pack_start(&page, true, true, 0);
        mount(shell.clone()).unwrap();
    }
    window.close();
}
