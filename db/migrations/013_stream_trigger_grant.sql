-- Creating a stream trigger requires EXECUTE on its function; the modeler role applies models.
GRANT EXECUTE ON FUNCTION events.emit_change() TO modeler;
