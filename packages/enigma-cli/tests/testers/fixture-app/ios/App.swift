import SwiftUI

/// A small app with known bugs for the testers' device check: the task count never changes, "Export" crashes.
@main
struct TesterTasksApp: App {
    var body: some Scene { WindowGroup { Root() } }
}

struct Root: View {
    @AppStorage("name") private var saved = ""
    @State private var name = ""
    @State private var password = ""
    @State private var error = ""

    var body: some View {
        if saved.isEmpty {
            VStack(spacing: 16) {
                Text("Welcome").font(.title)
                TextField("Name", text: $name).textFieldStyle(.roundedBorder)
                SecureField("Password", text: $password).textFieldStyle(.roundedBorder).textContentType(.oneTimeCode)
                Text(error)
                Button("Continue") {
                    if name.isEmpty || password.count < 6 { error = "Error: name and password required" } else { saved = name }
                }.frame(minHeight: 44)
                Spacer()
            }.padding()
        } else { Tasks(name: saved) }
    }
}

struct Tasks: View {
    let name: String
    @State private var task = ""
    @State private var tasks: [String] = []

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Text("Hello \(name)")
                Text("0 tasks")
                TextField("New task", text: $task).textFieldStyle(.roundedBorder)
                Button("Add") { if !task.isEmpty { tasks.append(task); task = "" } }.frame(minHeight: 44)
                ForEach(tasks, id: \.self) { Text("Task: \($0)") }
                NavigationLink("Settings") {
                    VStack {
                        Text("Version 1")
                        Button("Export") { fatalError("export is broken") }.frame(minHeight: 44)
                    }.navigationTitle("Settings")
                }.frame(minHeight: 44)
                Spacer()
            }.padding().navigationTitle("Tasks")
        }
    }
}
