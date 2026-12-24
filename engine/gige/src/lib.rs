//! A camera on the network, for vision software that takes GigE Vision cameras: GVCP control, GVSP streaming and a
//! GenICam description of its features. The pictures come from a [`Source`].
//!
//! A device has an IPv4 address and the fixed port 3956. A [`server::Server`] is one device with a stream for each
//! camera, or several devices with an address each, which [`addresses`] can add to the adapter.

pub mod addresses;
mod device;
mod gvsp;
mod image;
pub mod nic;
pub mod server;
mod xml;

pub use device::{Feed, FeedStatus, Identity, MAX_FEEDS, Rate, Settings, Status};
pub use image::{PixelFormat, Picture, Pixels};

/// The UDP port that every GigE Vision device takes commands on.
pub const PORT: u16 = 3956;

/// Where the pictures come from. It may take as long as a picture needs.
pub trait Source: Send + Sync + 'static {
    /// The picture of the camera with this [`Feed::key`]. Each camera has a thread of its own that calls this.
    fn picture(&self, key: u32) -> Result<Picture, String>;
}
